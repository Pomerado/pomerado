use crate::{ContractError, Policy};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::HashSet;

const MAX_ISSUES: usize = 20;
const MAX_PATH: usize = 200;

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ShapeCheck {
    Accepted(Value),
    Refused(ShapeRefusal),
}

#[derive(Serialize)]
pub struct ShapeRefusal {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issues: Option<Vec<ShapeIssue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub more: Option<usize>,
    pub message: String,
}

#[derive(Serialize, PartialEq, Eq, Hash)]
pub struct ShapeIssue {
    pub path: String,
    pub issue: IssueKind,
}

#[derive(Clone, Copy, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum IssueKind {
    Missing,
    Invalid,
}

enum Shape<'a> {
    Scalar {
        kind: &'a str,
        values: Option<&'a [Value]>,
    },
    Struct(Vec<(&'a str, bool, Shape<'a>)>),
    Array(Box<Shape<'a>>),
    ScalarUnion(Vec<Shape<'a>>),
    TaggedUnion {
        key: &'a str,
        branches: Vec<Shape<'a>>,
    },
}

fn literal_eq(left: &Value, right: &Value) -> bool {
    if let (Some(left), Some(right)) = (left.as_f64(), right.as_f64()) {
        left == right
    } else {
        left == right
    }
}

fn scalar_matches(kind: &str, value: &Value) -> bool {
    match kind {
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "number" => value.is_number(),
        "integer" => value
            .as_f64()
            .is_some_and(|number| number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0),
        _ => false,
    }
}

impl<'a> Shape<'a> {
    fn tag(&self, key: &str) -> Option<&[Value]> {
        let Self::Struct(fields) = self else {
            return None;
        };
        fields.iter().find_map(|(name, required, field)| {
            if *name == key
                && *required
                && let Self::Scalar {
                    values: Some(values),
                    ..
                } = field
            {
                Some(*values)
            } else {
                None
            }
        })
    }

    fn parse(value: &'a Value, depth: usize, remaining: &mut usize) -> Option<Self> {
        *remaining = remaining.checked_sub(1)?;
        if depth > 32 {
            return None;
        }
        let object = value.as_object()?;
        let kind = object.get("type").and_then(Value::as_str);
        let allowed = match kind {
            Some("object") => &["type", "properties", "required", "additionalProperties"][..],
            Some("array") => &["type", "items"],
            Some("boolean" | "integer" | "null" | "number" | "string") => &["type", "enum"],
            None if object.contains_key("anyOf") => &["anyOf"],
            _ => return None,
        };
        if object.keys().any(|key| {
            !allowed.contains(&key.as_str())
                && !matches!(
                    key.as_str(),
                    "$schema" | "$comment" | "title" | "description" | "examples" | "default"
                )
        }) {
            return None;
        }
        match kind {
            Some("object") => {
                if object.get("additionalProperties") != Some(&Value::Bool(false)) {
                    return None;
                }
                let fields = object.get("properties")?.as_object()?;
                if fields.is_empty() {
                    return None;
                }
                let required = match object.get("required") {
                    Some(value) => value.as_array()?.as_slice(),
                    None => &[],
                };
                if required
                    .iter()
                    .any(|name| !name.as_str().is_some_and(|name| fields.contains_key(name)))
                {
                    return None;
                }
                fields
                    .iter()
                    .map(|(key, child)| {
                        Some((
                            key.as_str(),
                            required.iter().any(|name| name == key),
                            Self::parse(child, depth + 1, remaining)?,
                        ))
                    })
                    .collect::<Option<Vec<_>>>()
                    .map(Self::Struct)
            }
            Some("array") => Some(Self::Array(Box::new(Self::parse(
                object.get("items")?,
                depth + 1,
                remaining,
            )?))),
            Some(kind) => {
                let values = match object.get("enum") {
                    Some(value) => Some(value.as_array()?.as_slice()),
                    None => None,
                };
                if values.is_some_and(|values| {
                    values.is_empty() || values.iter().any(|value| !scalar_matches(kind, value))
                }) {
                    return None;
                }
                Some(Self::Scalar { kind, values })
            }
            None => {
                let branches: Vec<_> = object
                    .get("anyOf")?
                    .as_array()?
                    .iter()
                    .map(|value| Self::parse(value, depth + 1, remaining))
                    .collect::<Option<_>>()?;
                if branches.len() < 2 {
                    return None;
                }
                if branches
                    .iter()
                    .all(|branch| matches!(branch, Self::Scalar { .. }))
                {
                    return Some(Self::ScalarUnion(branches));
                }
                let Self::Struct(first) = branches.first()? else {
                    return None;
                };
                let key = first.iter().find_map(|(key, _, _)| {
                    let mut seen = Vec::new();
                    branches
                        .iter()
                        .all(|branch| {
                            branch.tag(key).is_some_and(|values| {
                                values.iter().all(|value| {
                                    if seen.iter().any(|prior| literal_eq(prior, value)) {
                                        return false;
                                    }
                                    seen.push(value.clone());
                                    true
                                })
                            })
                        })
                        .then_some(*key)
                })?;
                if branches.iter().any(|branch| matches!(branch, Self::Struct(fields)
                    if fields.iter().any(|(name, _, shape)| *name != key && matches!(shape, Self::Scalar { values: Some(values), .. } if values.len() == 1)))) {
                    return None;
                }
                Some(Self::TaggedUnion { key, branches })
            }
        }
    }

    fn scalar_accepts(&self, value: &Value) -> bool {
        match self {
            Self::Scalar { kind, values } => {
                scalar_matches(kind, value)
                    && values.is_none_or(|values| {
                        values.iter().any(|expected| literal_eq(expected, value))
                    })
            }
            Self::ScalarUnion(branches) => {
                branches.iter().any(|branch| branch.scalar_accepts(value))
            }
            _ => false,
        }
    }

    fn check(
        &self,
        value: &Value,
        path: &str,
        matches: &mut Matches,
    ) -> Result<Value, ContractError> {
        matches.remaining = matches
            .remaining
            .checked_sub(1)
            .ok_or(ContractError::SchemaNeedsHost)?;
        match self {
            Self::Scalar { .. } | Self::ScalarUnion(_) if self.scalar_accepts(value) => {
                return Ok(value.clone());
            }
            Self::Struct(fields) => {
                if let Some(object) = value.as_object() {
                    let mut normalized = Map::new();
                    for (name, required, shape) in fields {
                        let at = property_path(path, name);
                        if let Some(value) = object.get(*name) {
                            normalized
                                .insert((*name).to_owned(), shape.check(value, &at, matches)?);
                        } else if *required {
                            matches.issue(&at, IssueKind::Missing)?;
                        }
                    }
                    return Ok(Value::Object(normalized));
                }
            }
            Self::Array(shape) => {
                if let Some(array) = value.as_array() {
                    return array
                        .iter()
                        .enumerate()
                        .map(|(index, child)| {
                            shape.check(child, &format!("{path}[{index}]"), matches)
                        })
                        .collect::<Result<_, _>>()
                        .map(Value::Array);
                }
            }
            Self::TaggedUnion { key, branches } => {
                if let Some(object) = value.as_object() {
                    let at = property_path(path, key);
                    if let Some(tag) = object.get(*key) {
                        if let Some(shape) = branches.iter().find(|branch| {
                            branch.tag(key).is_some_and(|tags| {
                                tags.iter().any(|candidate| literal_eq(candidate, tag))
                            })
                        }) {
                            return shape.check(value, path, matches);
                        }
                        matches.issue(&at, IssueKind::Invalid)?;
                    } else {
                        matches.issue(&at, IssueKind::Missing)?;
                    }
                    return Ok(Value::Null);
                }
            }
            _ => {}
        }
        matches.issue(path, IssueKind::Invalid)?;
        Ok(Value::Null)
    }
}

fn property_path(base: &str, key: &str) -> String {
    if key
        .as_bytes()
        .first()
        .is_some_and(|c| c.is_ascii_alphabetic() || matches!(c, b'_' | b'$'))
        && key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$'))
    {
        if base.is_empty() {
            key.to_owned()
        } else {
            format!("{base}.{key}")
        }
    } else {
        format!("{base}[{}]", Value::String(key.to_owned()))
    }
}

fn folded_path(path: &str) -> Result<String, ContractError> {
    let mut units = path.encode_utf16();
    let head = units.by_ref().take(MAX_PATH - 1).collect::<Vec<_>>();
    let truncated;
    let path = if units.take(2).count() == 2 {
        truncated = String::from_utf16(&head).map_err(|_| ContractError::SchemaNeedsHost)? + "…";
        truncated.as_str()
    } else {
        path
    };
    let mut rest = path;
    let mut folded = String::new();
    while let Some((before, after)) = rest.split_once('[') {
        folded.push_str(before);
        folded.push('[');
        let digits = after.bytes().take_while(u8::is_ascii_digit).count();
        rest = if digits > 0 && after.as_bytes().get(digits) == Some(&b']') {
            &after[digits..]
        } else {
            after
        };
    }
    folded.push_str(rest);
    Ok(folded)
}

struct Matches {
    remaining: usize,
    issues: Vec<ShapeIssue>,
    seen: HashSet<(String, IssueKind)>,
}

impl Matches {
    fn issue(&mut self, path: &str, issue: IssueKind) -> Result<(), ContractError> {
        let path = folded_path(path)?;
        if self.seen.insert((path.clone(), issue)) && self.issues.len() < MAX_ISSUES {
            self.issues.push(ShapeIssue { path, issue });
        }
        Ok(())
    }
}

pub(crate) fn check(
    policy: Policy,
    shape: &Value,
    output: &Value,
) -> Result<ShapeCheck, ContractError> {
    let shape = Shape::parse(shape, 0, &mut 10_000).ok_or(ContractError::SchemaNeedsHost)?;
    let mut matches = Matches {
        remaining: 50_000,
        issues: Vec::new(),
        seen: HashSet::new(),
    };
    let normalized = shape.check(output, "", &mut matches)?;
    if matches.issues.is_empty() {
        return Ok(ShapeCheck::Accepted(normalized));
    }
    if policy != Policy::Current {
        return Ok(ShapeCheck::Refused(ShapeRefusal {
            issues: None,
            more: None,
            message: String::new(),
        }));
    }
    let more = matches.seen.len() - matches.issues.len();
    let places = matches
        .issues
        .iter()
        .map(|found| {
            let where_ = if found.path.is_empty() {
                "the output itself"
            } else {
                &found.path
            };
            let kind = match found.issue {
                IssueKind::Missing => "missing",
                IssueKind::Invalid => "invalid",
            };
            format!("{where_} ({kind})")
        })
        .collect::<Vec<_>>()
        .join(", ");
    let extra = if more == 0 {
        String::new()
    } else {
        format!(
            ", and {more} more place{}",
            if more == 1 { "" } else { "s" }
        )
    };
    Ok(ShapeCheck::Refused(ShapeRefusal {
        issues: Some(matches.issues),
        more: (more > 0).then_some(more),
        message: format!("The output does not match the tool's output schema at {places}{extra}."),
    }))
}
