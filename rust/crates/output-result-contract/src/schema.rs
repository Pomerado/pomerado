use crate::{ContractError, Policy, SchemaFacts};
use serde_json::{Map, Value};
use std::collections::HashSet;

type Object = Map<String, Value>;
const NODE_LIMIT: usize = 10_000;
const MATERIAL_LIMIT: usize = 1024 * 1024;
const UNION_DEPTH: usize = 8;
const REFUSED: &str = "refused";

#[derive(Clone, Copy)]
enum Scope {
    All,
    Branch,
    Properties,
    Listed,
}

impl Scope {
    fn next(self, key: &str) -> Option<Self> {
        match self {
            Self::All => Some(self),
            Self::Branch if matches!(key, "anyOf" | "oneOf" | "allOf") => Some(self),
            Self::Branch if key == "properties" => Some(Self::Properties),
            Self::Properties if matches!(key, "status" | "reason") => Some(Self::Listed),
            Self::Listed if matches!(key, "anyOf" | "oneOf") => Some(self),
            _ => None,
        }
    }
}

fn annotated(key: &str) -> bool {
    matches!(
        key,
        "$comment" | "deprecated" | "description" | "examples" | "readOnly" | "title" | "writeOnly"
    )
}

fn all_of(value: &Object) -> impl Iterator<Item = &Value> {
    value
        .get("allOf")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn array_index(key: &str) -> bool {
    key.parse::<u32>().is_ok_and(|index| {
        index < u32::MAX && !key.starts_with('+') && (key.len() == 1 || !key.starts_with('0'))
    })
}

fn ordered_eq(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .filter(|(key, _)| array_index(key))
                    .all(|(key, value)| {
                        right.get(key).is_some_and(|other| ordered_eq(value, other))
                    })
                && left
                    .keys()
                    .filter(|key| !array_index(key))
                    .eq(right.keys().filter(|key| !array_index(key)))
                && left
                    .iter()
                    .filter(|(key, _)| !array_index(key))
                    .all(|(key, value)| ordered_eq(value, &right[key]))
        }
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| ordered_eq(left, right))
        }
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        _ => left == right,
    }
}

fn conjoin(target: Object, siblings: Object) -> Object {
    const DEPENDENCIES: &[&[&str]] = &[
        &[
            "additionalProperties",
            "patternProperties",
            "properties",
            "unevaluatedProperties",
        ],
        &[
            "additionalItems",
            "contains",
            "items",
            "maxContains",
            "minContains",
            "prefixItems",
            "unevaluatedItems",
        ],
        &["else", "if", "then"],
    ];
    let differs = |key: &str| {
        siblings.get(key).is_some_and(|value| {
            target
                .get(key)
                .is_none_or(|prior| !ordered_eq(prior, value))
        })
    };
    if DEPENDENCIES.iter().any(|keys| {
        keys.iter().any(|&key| target.contains_key(key)) && keys.iter().any(|key| differs(key))
    }) {
        let mut both: Vec<_> = all_of(&siblings).cloned().collect();
        both.push(Value::Object(target));
        let mut combined = siblings;
        combined.insert("allOf".into(), Value::Array(both));
        return combined;
    }
    let held: Object = target
        .iter()
        .filter(|(key, _)| key.as_str() != "default" && !annotated(key) && differs(key))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    let mut combined = target;
    combined.extend(siblings);
    if !held.is_empty() {
        let mut both: Vec<_> = all_of(&combined).cloned().collect();
        both.push(Value::Object(held));
        combined.insert("allOf".into(), Value::Array(both));
    }
    combined
}

struct Inliner<'a> {
    definitions: Option<&'a Object>,
    expanding: HashSet<String>,
    nodes: usize,
    material: usize,
    needs_host: bool,
}

impl<'a> Inliner<'a> {
    fn root(root: &'a Object, scope: Scope) -> Result<Option<Object>, ContractError> {
        let mut inliner = Self {
            definitions: root.get("$defs").and_then(Value::as_object),
            expanding: HashSet::new(),
            nodes: 0,
            material: 0,
            needs_host: false,
        };
        let result = inliner.object(root, &[], scope, 0);
        if inliner.needs_host {
            Err(ContractError::SchemaNeedsHost)
        } else {
            Ok(result)
        }
    }

    fn count(&mut self, depth: usize) -> Option<()> {
        self.nodes += 1;
        (self.nodes <= NODE_LIMIT).then_some(())?;
        self.charge(1, depth)
    }

    fn charge(&mut self, bytes: usize, depth: usize) -> Option<()> {
        self.material = self.material.saturating_add(bytes);
        if self.material > MATERIAL_LIMIT || depth > 128 {
            self.needs_host = true;
            return None;
        }
        Some(())
    }

    fn charge_subtree(&mut self, value: &Value, depth: usize) -> Option<()> {
        self.charge(1, depth)?;
        match value {
            Value::Object(object) => {
                for (key, child) in object {
                    self.charge(key.len(), depth)?;
                    self.charge_subtree(child, depth + 1)?;
                }
            }
            Value::Array(values) => {
                for child in values {
                    self.charge_subtree(child, depth + 1)?;
                }
            }
            Value::String(text) => self.charge(text.len(), depth)?,
            _ => {}
        }
        Some(())
    }

    fn visit(&mut self, value: &Value, scope: Scope, depth: usize) -> Option<Value> {
        match value {
            Value::Array(values) => {
                self.count(depth)?;
                values
                    .iter()
                    .map(|child| self.visit(child, scope, depth + 1))
                    .collect::<Option<Vec<_>>>()
                    .map(Value::Array)
            }
            Value::Object(object) => self.object(object, &[], scope, depth).map(Value::Object),
            _ => {
                self.charge_subtree(value, depth)?;
                Some(value.clone())
            }
        }
    }

    fn object(
        &mut self,
        object: &Object,
        skip: &[&str],
        scope: Scope,
        depth: usize,
    ) -> Option<Object> {
        self.count(depth)?;
        if !skip.contains(&"$ref")
            && let Some(reference) = object.get("$ref").and_then(Value::as_str)
        {
            let key = reference
                .strip_prefix("#/$defs/")
                .filter(|key| !key.is_empty() && !key.contains('/'))?
                .replace("~1", "/")
                .replace("~0", "~");
            let target = self.definitions?.get(&key)?.as_object()?;
            if !self.expanding.insert(key.clone()) {
                return None;
            }
            let target = self.object(target, &[], scope, depth + 1)?;
            let siblings = self.object(object, &["$ref"], scope, depth + 1)?;
            self.expanding.remove(&key);
            return Some(conjoin(target, siblings));
        }
        if !skip.contains(&"allOf")
            && let Some([Value::Object(only)]) = object
                .get("allOf")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
        {
            let target = self.object(only, &[], scope, depth + 1)?;
            let skipped = if skip.contains(&"$ref") {
                &["$ref", "allOf"][..]
            } else {
                &["allOf"][..]
            };
            return Some(conjoin(
                target,
                self.object(object, skipped, scope, depth + 1)?,
            ));
        }
        object
            .iter()
            .filter(|(key, _)| key.as_str() != "$defs" && !skip.contains(&key.as_str()))
            .map(|(key, child)| {
                self.charge(key.len(), depth)?;
                let copy = match scope.next(key) {
                    Some(scope) => self.visit(child, scope, depth + 1)?,
                    None => {
                        self.charge_subtree(child, depth + 1)?;
                        child.clone()
                    }
                };
                Some((key.clone(), copy))
            })
            .collect()
    }
}

fn union(object: &Object) -> Option<&Vec<Value>> {
    object
        .get("anyOf")
        .filter(|v| !v.is_null())
        .or_else(|| object.get("oneOf"))
        .and_then(Value::as_array)
}

fn branches<'a>(value: &'a Value, depth: usize, flattened: &mut Vec<&'a Value>) {
    if depth < UNION_DEPTH
        && let Some(object) = value.as_object()
        && let mut keywords = object.keys().filter(|key| !annotated(key))
        && let Some(key) = keywords.next()
        && matches!(key.as_str(), "anyOf" | "oneOf")
        && keywords.next().is_none()
        && let Some(children) = union(object).filter(|children| !children.is_empty())
    {
        for child in children {
            branches(child, depth + 1, flattened);
        }
    } else {
        flattened.push(value);
    }
}

fn listed(schema: &Value) -> Option<Vec<&str>> {
    let object = schema.as_object()?;
    if let Some(value) = object.get("const") {
        return Some(vec![value.as_str()?]);
    }
    if let Some(values) = object.get("enum").and_then(Value::as_array) {
        return (!values.is_empty()).then(|| values.iter().map(Value::as_str).collect())?;
    }
    let choices = union(object).filter(|choices| !choices.is_empty())?;
    choices.iter().try_fold(Vec::new(), |mut all, branch| {
        all.extend(listed(branch)?);
        Some(all)
    })
}

fn reason_code(value: &str) -> bool {
    value.len() <= 64
        && value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && value
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
}

fn refusal(branch: &Value) -> Option<Vec<&str>> {
    let required = branch.get("required")?.as_array()?;
    let properties = branch.get("properties")?.as_object()?;
    if !required.iter().any(|value| value == "status")
        || !required.iter().any(|value| value == "reason")
    {
        return None;
    }
    if listed(properties.get("status")?)?.as_slice() != [REFUSED] {
        return None;
    }
    listed(properties.get("reason")?)
        .filter(|reasons| reasons.iter().all(|value| reason_code(value)))
}

fn admits_refused(branch: &Value, modern: bool) -> Result<bool, ContractError> {
    let Some(object) = branch.as_object() else {
        return Ok(branch != &Value::Bool(false));
    };
    if object
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|kind| kind != "object")
    {
        return Ok(false);
    }
    let Some(status) = object
        .get("properties")
        .and_then(|properties| properties.get("status"))
    else {
        return Ok(
            object.get("additionalProperties") != Some(&Value::Bool(false))
                || object.contains_key("patternProperties"),
        );
    };
    if let Some(values) = listed(status) {
        return Ok(values.contains(&REFUSED));
    }
    if modern
        && status.get("type").and_then(Value::as_str) == Some("string")
        && !["const", "enum", "anyOf", "oneOf"]
            .iter()
            .any(|key| status.get(key).is_some())
        && let Some(pattern) = status.get("pattern").and_then(Value::as_str)
    {
        if pattern.len() > 128
            || pattern.contains('{')
            || pattern.matches(['(', '*', '+', '?', '|']).count() > 8
        {
            return Err(ContractError::PatternNeedsHost);
        }
        return Ok(
            regress::Regex::with_flags(pattern, "u").map_or(true, |rx| rx.find(REFUSED).is_some())
        );
    }
    Ok(true)
}

fn lists_refused(schema: &Value, depth: usize) -> bool {
    depth <= UNION_DEPTH * 2
        && (schema
            .get("properties")
            .and_then(|properties| properties.get("status"))
            .and_then(listed)
            .is_some_and(|states| states.contains(&REFUSED))
            || ["anyOf", "oneOf", "allOf"]
                .iter()
                .filter_map(|key| schema.get(key).and_then(Value::as_array))
                .flatten()
                .any(|branch| lists_refused(branch, depth + 1)))
}

pub(crate) fn facts(policy: Policy, schema: &Value) -> Result<SchemaFacts, ContractError> {
    let modern = policy == Policy::Current;
    if policy == Policy::BeforeRefusal {
        return Ok(SchemaFacts {
            declared_refusal_reasons: None,
            unreadable_refusal: None,
        });
    }
    let empty = || SchemaFacts {
        declared_refusal_reasons: Some(Vec::new()),
        unreadable_refusal: modern.then_some(false),
    };
    let Some(schema) = schema.as_object() else {
        return Ok(empty());
    };
    let root = match Inliner::root(schema, Scope::All)? {
        Some(root) => Some(root),
        None if modern => Inliner::root(schema, Scope::Branch)?,
        None => None,
    };
    let Some(root) = root else { return Ok(empty()) };
    let root = Value::Object(root);
    let mut candidates = Vec::new();
    match root.as_object().and_then(union) {
        Some(children) if modern => {
            for child in children {
                branches(child, 0, &mut candidates);
            }
        }
        Some(children) => candidates.extend(children),
        None => candidates.push(&root),
    }
    let mut reasons = Vec::new();
    let mut known = HashSet::new();
    for branch in candidates {
        if let Some(values) = refusal(branch) {
            reasons.extend(
                values
                    .into_iter()
                    .filter(|reason| known.insert(*reason))
                    .map(str::to_owned),
            );
        } else if admits_refused(branch, modern)? {
            reasons.clear();
            break;
        }
    }
    Ok(SchemaFacts {
        unreadable_refusal: modern.then(|| reasons.is_empty() && lists_refused(&root, 0)),
        declared_refusal_reasons: Some(reasons),
    })
}
