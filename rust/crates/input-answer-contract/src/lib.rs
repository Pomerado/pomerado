#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

const MAX_TEXT: usize = 16_384;
type Object = Map<String, Value>;

#[derive(Clone, Copy, PartialEq, Eq)]
enum AnswerPolicy {
    TrimmedOptionLabels,
    FoldedOptionLabels,
    CredentialDecline,
    Current,
}

impl AnswerPolicy {
    fn for_version(version: &str) -> Result<Self, ContractError> {
        match version {
            "0.4.0-canary.88" | "0.4.0-canary.90" | "0.4.0-canary.93" | "0.4.0-canary.99" => {
                Ok(Self::TrimmedOptionLabels)
            }
            "0.4.0-canary.126" | "0.4.0-canary.127" => Ok(Self::FoldedOptionLabels),
            "0.4.0-canary.332" | "0.4.0-canary.352" => Ok(Self::CredentialDecline),
            "0.4.0-canary.1615" => Ok(Self::Current),
            _ => Err(ContractError::UnsupportedVersion),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AnswerDecision {
    Accepted(Object),
    Refused(Refusal),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Refusal {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question_id: Option<String>,
    pub reason: RefusalReason,
    pub message: &'static str,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RefusalReason {
    MissingAnswer,
    UnexpectedAnswer,
    Malformed,
    UnofferedOption,
    OtherNotAllowed,
    NoteNotAllowed,
    SelectionBounds,
    TooLong,
    UsernameNotAllowed,
    PasswordRequired,
}
use RefusalReason::*;

#[derive(Debug)]
pub enum ContractError {
    InvalidWire,
    UnsupportedRequest,
    UnsupportedVersion,
}

impl ContractError {
    pub fn message(&self) -> &'static str {
        match self {
            Self::InvalidWire => "Invalid input-answer wire value",
            Self::UnsupportedRequest => "Unsupported decoded input request",
            Self::UnsupportedVersion => "Unsupported input-answer contract version",
        }
    }
}

#[derive(Deserialize)]
struct InputRequest {
    questions: Vec<Question>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Question {
    id: String,
    #[serde(default)]
    optional: bool,
    #[serde(flatten)]
    kind: QuestionKind,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum QuestionKind {
    Choice {
        options: Vec<InputOption>,
        #[serde(default)]
        allow_other: bool,
        #[serde(default)]
        allow_note: bool,
    },
    MultiChoice {
        options: Vec<InputOption>,
        min_selections: usize,
        max_selections: usize,
        #[serde(default)]
        allow_other: bool,
        #[serde(default)]
        allow_note: bool,
    },
    Text {
        max_length: Option<usize>,
    },
    Secret {
        max_length: Option<usize>,
        #[serde(default)]
        allow_decline: bool,
    },
    Confirm {
        follow_up: Option<Value>,
    },
    Credential {
        fields: LoginFields,
        allow_save: bool,
        #[serde(default)]
        allow_code_save: bool,
        #[serde(default)]
        allow_decline: bool,
        current_step: Option<LoginStep>,
    },
    BrowserHandoff,
    File,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InputOption {
    id: String,
    label: String,
    masked_label: Option<String>,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum LoginFields {
    UsernamePassword,
    Password,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginStep {
    identifier_kinds: Vec<String>,
    password: bool,
}

fn refuse(question_id: Option<&str>, reason: RefusalReason) -> AnswerDecision {
    AnswerDecision::Refused(Refusal {
        question_id: question_id.map(str::to_owned),
        reason,
        message: "",
    })
}

fn option_id(text: &str) -> bool {
    (1..=64).contains(&text.len())
        && text
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
}

fn question_id(text: &str) -> bool {
    option_id(text) && text.as_bytes()[0].is_ascii_lowercase()
}

fn text_between(value: &Value, min: usize, max: usize) -> Option<&str> {
    value
        .as_str()
        .filter(|s| (min..=max).contains(&s.encode_utf16().count()))
}

fn text(value: &Value) -> Option<&str> {
    text_between(value, 1, MAX_TEXT)
}

fn closed_object<'a>(value: &'a Value, fields: &[&str]) -> Option<&'a Object> {
    value
        .as_object()
        .filter(|object| object.keys().all(|k| fields.contains(&k.as_str())))
}

fn optional_text(object: &Object, key: &str) -> Result<Option<String>, RefusalReason> {
    object
        .get(key)
        .map(|value| text(value).map(str::to_owned).ok_or(Malformed))
        .transpose()
}

fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000D}' | ' ' | '\u{00A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}'
        | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

fn fold(policy: AnswerPolicy, text: &str) -> String {
    if policy == AnswerPolicy::TrimmedOptionLabels {
        return text.trim_matches(js_space).to_lowercase();
    }
    let normalized: String = text
        .nfkd()
        .filter(|c| !matches!(c, '\u{0300}'..='\u{036f}'))
        .nfc()
        .collect();
    normalized
        .split(js_space)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn offered(options: &[InputOption], selected: &str) -> bool {
    options.iter().any(|option| option.id == selected)
}

fn choose(
    policy: AnswerPolicy,
    options: &[InputOption],
    allow_other: bool,
    allow_note: bool,
    value: &Value,
) -> Result<Value, RefusalReason> {
    if let Some(id) = value.as_str().filter(|id| option_id(id)) {
        return offered(options, id)
            .then(|| value.clone())
            .ok_or(UnofferedOption);
    }
    if let Some(object) = closed_object(value, &["other"])
        && let Some(other) = object.get("other").and_then(text)
    {
        if !allow_other {
            return Err(OtherNotAllowed);
        }
        let said = fold(policy, other);
        let mut matches = options.iter().filter(|option| {
            [&option.label]
                .into_iter()
                .chain(option.masked_label.as_ref())
                .any(|label| {
                    fold(policy, label) == said
                        || fold(policy, &format!("{} ({label})", option.id)) == said
                })
        });
        return Ok(match (matches.next(), matches.next()) {
            (Some(option), None) => json!(option.id),
            _ => value.clone(),
        });
    }
    let object = closed_object(value, &["option", "note"]).ok_or(Malformed)?;
    let id = object
        .get("option")
        .and_then(Value::as_str)
        .filter(|id| option_id(id))
        .ok_or(Malformed)?;
    let note = optional_text(object, "note")?;
    if !offered(options, id) {
        return Err(UnofferedOption);
    }
    match note {
        Some(_) if !allow_note => Err(NoteNotAllowed),
        Some(_) => Ok(value.clone()),
        None => Ok(json!(id)),
    }
}

fn choose_many(
    options: &[InputOption],
    bounds: (usize, usize),
    allow_other: bool,
    allow_note: bool,
    value: &Value,
) -> Result<Value, RefusalReason> {
    let (array, other, note) = if let Some(array) = value.as_array() {
        (array, None, None)
    } else {
        let object = closed_object(value, &["options", "other", "note"]).ok_or(Malformed)?;
        (
            object
                .get("options")
                .and_then(Value::as_array)
                .ok_or(Malformed)?,
            optional_text(object, "other")?,
            optional_text(object, "note")?,
        )
    };
    let selected: Vec<_> = array
        .iter()
        .map(|value| value.as_str().filter(|id| option_id(id)).ok_or(Malformed))
        .collect::<Result<_, _>>()?;
    if selected.iter().collect::<HashSet<_>>().len() != selected.len() {
        return Err(Malformed);
    }
    if !selected.iter().all(|id| offered(options, id)) {
        return Err(UnofferedOption);
    }
    if other.is_some() && !allow_other {
        return Err(OtherNotAllowed);
    }
    if note.is_some() && !allow_note {
        return Err(NoteNotAllowed);
    }
    if selected.len() + usize::from(other.is_some()) < bounds.0 || selected.len() > bounds.1 {
        return Err(SelectionBounds);
    }
    Ok(if other.is_none() && note.is_none() {
        json!(array)
    } else {
        value.clone()
    })
}

fn credential(
    policy: AnswerPolicy,
    fields: &LoginFields,
    allow_save: bool,
    allow_code_save: bool,
    allow_decline: bool,
    current_step: Option<&LoginStep>,
    value: &Value,
) -> Result<Value, RefusalReason> {
    let object = closed_object(
        value,
        &[
            "username",
            "password",
            "identifierKind",
            "saveLogin",
            "declined",
        ],
    )
    .ok_or(Malformed)?;
    let save = object
        .get("saveLogin")
        .and_then(Value::as_bool)
        .ok_or(Malformed)?;
    let username = object
        .get("username")
        .map(|v| text_between(v, 1, 1024).ok_or(Malformed))
        .transpose()?;
    let password = object
        .get("password")
        .map(|v| text(v).ok_or(Malformed))
        .transpose()?;
    let kind = object
        .get("identifierKind")
        .map(|v| {
            v.as_str()
                .filter(|v| matches!(*v, "username" | "email" | "phone" | "account_number"))
                .ok_or(Malformed)
        })
        .transpose()?;
    if let Some(declined) = object.get("declined") {
        if !matches!(
            policy,
            AnswerPolicy::CredentialDecline | AnswerPolicy::Current
        ) || !matches!(declined.as_str(), Some("no_account" | "public_only"))
        {
            return Err(Malformed);
        }
        if !allow_decline || username.is_some() || password.is_some() || kind.is_some() || save {
            return Err(UnexpectedAnswer);
        }
        return Ok(value.clone());
    }
    if fields == &LoginFields::Password && username.is_some() {
        return Err(UsernameNotAllowed);
    }
    if fields == &LoginFields::UsernamePassword && username.is_none() {
        return Err(Malformed);
    }
    if save && !allow_save {
        return Err(UnexpectedAnswer);
    }
    if let Some(step) = current_step {
        let kinds = &step.identifier_kinds;
        let kind = kind.or(match kinds.as_slice() {
            [only] => Some(only.as_str()),
            _ => None,
        });
        if !kinds.is_empty() && !kind.is_some_and(|kind| kinds.iter().any(|id| id == kind)) {
            return Err(UnofferedOption);
        }
        if (!step.password && password.is_some()) || (kinds.is_empty() && kind.is_some()) {
            return Err(UnexpectedAnswer);
        }
        if step.password && password.is_none() {
            return Err(PasswordRequired);
        }
    } else {
        if kind.is_some() {
            return Err(UnexpectedAnswer);
        }
        if password.is_none()
            && (fields != &LoginFields::UsernamePassword
                || !allow_save
                || (save && !allow_code_save))
        {
            return Err(PasswordRequired);
        }
    }
    Ok(value.clone())
}

impl Question {
    fn offers_decline(&self, policy: AnswerPolicy) -> bool {
        policy == AnswerPolicy::Current
            && matches!(
                self.kind,
                QuestionKind::Secret {
                    allow_decline: true,
                    ..
                }
            )
    }

    fn declines(&self, policy: AnswerPolicy, answer: Option<&Value>) -> bool {
        self.offers_decline(policy)
            && answer
                .and_then(|value| closed_object(value, &["declined"]))
                .and_then(|answer| answer.get("declined"))
                .and_then(Value::as_bool)
                == Some(true)
    }

    fn validate(&self, policy: AnswerPolicy, value: &Value) -> Result<Value, RefusalReason> {
        use QuestionKind::*;
        let (kind, answer) = match &self.kind {
            Choice {
                options,
                allow_other,
                allow_note,
            } => (
                "choice",
                choose(policy, options, *allow_other, *allow_note, value)?,
            ),
            MultiChoice {
                options,
                min_selections,
                max_selections,
                allow_other,
                allow_note,
            } => (
                "multi_choice",
                choose_many(
                    options,
                    (*min_selections, *max_selections),
                    *allow_other,
                    *allow_note,
                    value,
                )?,
            ),
            Text { max_length } | Secret { max_length, .. } => {
                let text = text(value).ok_or(Malformed)?;
                if text.encode_utf16().count() > max_length.unwrap_or(MAX_TEXT) {
                    return Err(TooLong);
                }
                (
                    if matches!(self.kind, Text { .. }) {
                        "text"
                    } else {
                        "secret"
                    },
                    value.clone(),
                )
            }
            Confirm { follow_up } => {
                let object = closed_object(value, &["confirmed", "text"]).ok_or(Malformed)?;
                let confirmed = object
                    .get("confirmed")
                    .and_then(Value::as_bool)
                    .ok_or(Malformed)?;
                if let Some(text) = object.get("text") {
                    text_between(text, 0, MAX_TEXT).ok_or(Malformed)?;
                    if follow_up.is_none() || !confirmed {
                        return Err(UnexpectedAnswer);
                    }
                }
                ("confirm", value.clone())
            }
            Credential {
                fields,
                allow_save,
                allow_code_save,
                allow_decline,
                current_step,
            } => (
                "credential",
                credential(
                    policy,
                    fields,
                    *allow_save,
                    *allow_code_save,
                    *allow_decline,
                    current_step.as_ref(),
                    value,
                )?,
            ),
            BrowserHandoff => {
                let object = closed_object(value, &["done"]).ok_or(Malformed)?;
                if object.get("done").and_then(Value::as_bool) != Some(true) {
                    return Err(Malformed);
                }
                ("browser_handoff", value.clone())
            }
            File => {
                text_between(value, 1, 2048).ok_or(Malformed)?;
                ("file", value.clone())
            }
        };
        Ok(json!({ "type": kind, "value": answer }))
    }
}

/// Decide a complete set of caller answers against the host's already-decoded input request.
/// The host supplies the exact loaded core version. An unknown version can't answer.
/// This does not admit or authorize input requests, write consent, or store answers. The refusal
/// is the core's exact structured `InvalidAnswer` payload and its `Error.message`.
pub fn validate_answer(
    version: &str,
    request: Value,
    answers: &Value,
) -> Result<AnswerDecision, ContractError> {
    let policy = AnswerPolicy::for_version(version)?;
    let request: InputRequest =
        serde_json::from_value(request).map_err(|_| ContractError::UnsupportedRequest)?;
    if policy != AnswerPolicy::Current
        && request
            .questions
            .iter()
            .any(|q| matches!(q.kind, QuestionKind::BrowserHandoff | QuestionKind::File))
    {
        return Err(ContractError::UnsupportedRequest);
    }
    let Some(given) = answers
        .as_object()
        .filter(|object| object.keys().all(|id| question_id(id)))
    else {
        return Ok(refuse(None, Malformed));
    };
    if let Some(id) = given
        .keys()
        .find(|id| !request.questions.iter().any(|q| &q.id == *id))
    {
        return Ok(refuse(Some(id), UnexpectedAnswer));
    }
    let declining = request
        .questions
        .iter()
        .any(|q| q.declines(policy, given.get(&q.id)));
    let mut valid = Object::new();
    for question in request.questions {
        let Some(value) = given.get(&question.id) else {
            if (policy == AnswerPolicy::Current && question.optional)
                || (declining && !question.offers_decline(policy))
            {
                continue;
            }
            return Ok(refuse(Some(&question.id), MissingAnswer));
        };
        if !question.declines(policy, Some(value)) {
            match question.validate(policy, value) {
                Ok(answer) => {
                    valid.insert(question.id, answer);
                }
                Err(reason) => return Ok(refuse(Some(&question.id), reason)),
            }
        }
    }
    Ok(AnswerDecision::Accepted(valid))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireInput {
    version: String,
    request: Value,
    answers: Value,
}

/// JSON form for the WebAssembly adapter and fixture runner, not a tool-author API.
pub fn check_json(input: &str) -> Result<String, ContractError> {
    let input: WireInput = serde_json::from_str(input).map_err(|_| ContractError::InvalidWire)?;
    serde_json::to_string(&validate_answer(
        &input.version,
        input.request,
        &input.answers,
    )?)
    .map_err(|_| ContractError::InvalidWire)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unknown_version_cannot_decide_an_answer() {
        assert!(matches!(
            validate_answer("0.4.0-canary.0", json!({ "questions": [] }), &json!({})),
            Err(ContractError::UnsupportedVersion)
        ));
    }

    #[test]
    fn a_lone_surrogate_fails_the_wire_check_without_replacement() {
        assert!(matches!(
            check_json(
                r#"{"version":"0.4.0-canary.1615","request":{},"answers":{"name":"\ud800"}}"#
            ),
            Err(ContractError::InvalidWire)
        ));
    }
}
