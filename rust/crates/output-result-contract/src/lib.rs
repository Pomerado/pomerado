#![forbid(unsafe_code)]

mod portable;
mod schema;

pub use portable::{IssueKind, ShapeCheck, ShapeIssue, ShapeRefusal};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Policy {
    BeforeRefusal,
    Refusal,
    Current,
}

impl Policy {
    fn for_version(version: &str) -> Result<Self, ContractError> {
        match version {
            "0.4.0-canary.88" | "0.4.0-canary.90" | "0.4.0-canary.93" | "0.4.0-canary.99"
            | "0.4.0-canary.126" | "0.4.0-canary.127" => Ok(Self::BeforeRefusal),
            "0.4.0-canary.332" | "0.4.0-canary.352" => Ok(Self::Refusal),
            "0.4.0-canary.1615" => Ok(Self::Current),
            _ => Err(ContractError::UnsupportedVersion),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ContractError {
    InvalidWire,
    UnsupportedVersion,
    PatternNeedsHost,
    SchemaNeedsHost,
}

impl ContractError {
    pub fn message(&self) -> &'static str {
        match self {
            Self::InvalidWire => "Invalid output-result wire value",
            Self::UnsupportedVersion => "Unsupported output contract version",
            Self::PatternNeedsHost => "The output status pattern needs the host",
            Self::SchemaNeedsHost => "The declared output schema needs the host",
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaFacts {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub declared_refusal_reasons: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unreadable_refusal: Option<bool>,
}

/// Read the public core's schema facts without deciding whether a host may publish the schema.
/// An unavailable older function is represented by `None`, not an empty list or `false`.
pub fn output_schema_facts(version: &str, schema: &Value) -> Result<SchemaFacts, ContractError> {
    schema::facts(Policy::for_version(version)?, schema)
}

/// Check a complete JSON value against a shape known to come from the portable Effect subset:
/// plain nonempty structs, arrays, scalar types and enums, and simple unions. A published JSON
/// Schema alone cannot prove that the source omitted arbitrary refinements or transformations.
pub fn check_portable_shape(
    version: &str,
    shape: &Value,
    output: &Value,
) -> Result<ShapeCheck, ContractError> {
    portable::check(Policy::for_version(version)?, shape, output)
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolEffect {
    Read,
    Write,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Confirmation {
    Message,
    Readback,
    Unverifiable,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum RunnerEffect {
    NotSent,
    Possible,
    Verified,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum CommitState {
    NotSent,
    Sent,
    Confirmed,
}

#[derive(Deserialize)]
struct Commit {
    name: String,
    state: CommitState,
    setting: Option<bool>,
}

impl Commit {
    fn reported(&self) -> bool {
        !self.name.is_empty()
            && self.name.len() <= 48
            && self.name.as_bytes()[0].is_ascii_alphabetic()
            && self
                .name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            && self.setting != Some(false)
    }
}

#[derive(Deserialize)]
struct Write {
    confirmation: Confirmation,
    #[serde(default)]
    optional: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResultEvidence {
    effect: RunnerEffect,
    confirmation: Option<Confirmation>,
    write: Option<Write>,
    #[serde(default)]
    output_drift: bool,
    commits: Vec<Commit>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WebsiteEffect {
    NotStarted,
    Possible,
    Verified,
    Rejected,
}

impl ResultEvidence {
    fn website_effect(&self, policy: Policy, write: Option<&Write>) -> WebsiteEffect {
        let premature = policy == Policy::Current
            && self
                .commits
                .iter()
                .rfind(|mark| mark.setting != Some(true))
                .is_some_and(|last| {
                    last.state == CommitState::NotSent
                        && !write.is_some_and(|write| write.optional.contains(&last.name))
                        && self
                            .commits
                            .iter()
                            .any(|mark| mark.state == CommitState::Confirmed)
                });
        match self.effect {
            RunnerEffect::NotSent => WebsiteEffect::NotStarted,
            RunnerEffect::Possible => WebsiteEffect::Possible,
            RunnerEffect::Verified
                if premature || (write.is_some() && self.confirmation.is_none()) =>
            {
                WebsiteEffect::Possible
            }
            RunnerEffect::Verified => WebsiteEffect::Verified,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ResultDecision {
    Accepted(ResultValue),
    Refused(ResultRefusal),
}

#[derive(Serialize)]
pub struct ResultValue {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
}

#[derive(Serialize)]
pub struct ResultRefusal {
    pub outcome: ResultOutcome,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unconfirmed: Option<ResultValue>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultOutcome {
    pub code: &'static str,
    pub details: Value,
    pub write_status: Option<&'static str>,
    pub possible_commit: bool,
    pub retry: &'static str,
}

const MISSING_CONFIRMATION: &str =
    "The write returned without recording its confirmation, so it may have changed the website.";
const UNVERIFIABLE: &str =
    "This site offers no confirmation for the write, so it may have changed the website.";
const READ_BACK: &str = "Read the site back before any retry to see whether the action happened, and run the tool again only if it did not.";
const REBUILD: &str = "Build the tool again before relying on its result.";

fn failed(
    tool: Option<ToolEffect>,
    website: WebsiteEffect,
    unanswered: bool,
    write: Option<&Write>,
    output: Option<ResultValue>,
) -> ResultDecision {
    let write_status = (tool == Some(ToolEffect::Write)).then_some(match website {
        WebsiteEffect::Verified => "applied",
        WebsiteEffect::Possible => "may_have_applied",
        WebsiteEffect::Rejected => "not_applied",
        WebsiteEffect::NotStarted => "not_attempted",
    });
    let (code, details, possible_commit, retry, message) = if unanswered {
        let possible = website == WebsiteEffect::Possible
            || (website == WebsiteEffect::Verified && tool != Some(ToolEffect::Read));
        let remediation = if write_status == Some("applied") {
            "The website confirmed the action, so running the tool again would repeat it. Read the site back before any retry."
        } else if possible {
            "A step may already have changed the website, so read the site back before any retry. Then run it again and answer its question."
        } else {
            "Nothing changed on the website. Run it again and answer its question."
        };
        (
            "no_response",
            json!({"possible_commit": possible}),
            possible,
            if write_status == Some("applied") {
                "never"
            } else {
                "new_key"
            },
            format!(
                "The run asked a question that was not answered in time, so it stopped. {remediation}"
            ),
        )
    } else if website == WebsiteEffect::Possible {
        let lead = if tool != Some(ToolEffect::Write) {
            "The run did not confirm whether its website action took effect, so it may have changed the website."
        } else if write.is_some_and(|write| write.confirmation == Confirmation::Unverifiable) {
            UNVERIFIABLE
        } else {
            MISSING_CONFIRMATION
        };
        (
            "outcome_unknown",
            json!({}),
            true,
            "never",
            format!("{lead} {READ_BACK}"),
        )
    } else {
        (
            "invalid_output",
            json!({}),
            false,
            "never",
            format!(
                "The run's result did not match the tool's output schema. Nothing changed on the website. {REBUILD}"
            ),
        )
    };
    ResultDecision::Refused(ResultRefusal {
        outcome: ResultOutcome {
            code,
            details,
            write_status,
            possible_commit,
            retry,
        },
        message,
        unconfirmed: output,
    })
}

/// Decide a complete runner result against the published shape and its trusted proof.
/// The runner's existing Effect schema verdict (`outputDrift`) stays authoritative for Effect
/// transformations and refinements. Only pass final proof that covers every dispatch channel;
/// progress events or a continuation journal alone cannot prove that nothing was sent.
pub fn check_output_result(
    version: &str,
    declared: Option<ToolEffect>,
    result: &Value,
    unanswered: bool,
) -> Result<ResultDecision, ContractError> {
    let policy = Policy::for_version(version)?;
    let shape = result
        .get("schemas")
        .and_then(|schemas| schemas.get("output"))
        .ok_or(ContractError::InvalidWire)?;
    let evidence = ResultEvidence::deserialize(result).map_err(|_| ContractError::InvalidWire)?;
    if evidence.confirmation == Some(Confirmation::Unverifiable) {
        return Err(ContractError::InvalidWire);
    }
    let output = ResultValue {
        output: result.get("output").cloned(),
    };
    let drift = policy != Policy::BeforeRefusal && evidence.output_drift;
    let tool = if evidence.write.is_some() {
        ToolEffect::Write
    } else {
        declared.unwrap_or(ToolEffect::Read)
    };
    let commit_reported = evidence.commits.iter().all(Commit::reported);
    let no_commit = commit_reported
        && !evidence.commits.is_empty()
        && evidence
            .commits
            .iter()
            .all(|commit| commit.state == CommitState::NotSent);
    if tool == ToolEffect::Read {
        if !drift {
            return Ok(ResultDecision::Accepted(output));
        }
        let failed_tool =
            declared.or_else(|| (!evidence.commits.is_empty()).then_some(ToolEffect::Write));
        let mut website = if failed_tool == Some(ToolEffect::Read) {
            WebsiteEffect::NotStarted
        } else {
            evidence.website_effect(policy, None)
        };
        if !unanswered && no_commit && website == WebsiteEffect::Possible {
            website = WebsiteEffect::Rejected;
        }
        return Ok(failed(failed_tool, website, unanswered, None, None));
    }
    let write = evidence.write.as_ref();
    let website = evidence.website_effect(policy, write);
    let settings_only = policy == Policy::Current
        && website == WebsiteEffect::Possible
        && commit_reported
        && evidence
            .commits
            .iter()
            .any(|commit| commit.setting == Some(true) && commit.state != CommitState::NotSent)
        && evidence
            .commits
            .iter()
            .any(|commit| commit.setting != Some(true))
        && evidence
            .commits
            .iter()
            .all(|commit| commit.setting == Some(true) || commit.state == CommitState::NotSent);
    if policy != Policy::BeforeRefusal
        && !drift
        && (no_commit || settings_only)
        && evidence.effect != RunnerEffect::Verified
        && let Some(value) = output
            .output
            .as_ref()
            .filter(|value| value.get("status").and_then(Value::as_str) == Some("refused"))
        && let Some(reason) = value.get("reason").and_then(Value::as_str)
        && schema::facts(policy, shape)?
            .declared_refusal_reasons
            .is_some_and(|reasons| reasons.iter().any(|code| code == reason))
    {
        return Ok(ResultDecision::Accepted(output));
    }
    match website {
        WebsiteEffect::Verified | WebsiteEffect::NotStarted => Ok(ResultDecision::Accepted(output)),
        WebsiteEffect::Possible if drift && !unanswered && no_commit => Ok(failed(
            Some(ToolEffect::Write),
            WebsiteEffect::Rejected,
            false,
            write,
            None,
        )),
        WebsiteEffect::Possible => Ok(failed(
            Some(ToolEffect::Write),
            website,
            false,
            write,
            Some(output),
        )),
        WebsiteEffect::Rejected => unreachable!(),
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Wire {
    Facts {
        version: String,
        #[serde(rename = "outputSchema")]
        output_schema: Value,
    },
    Shape {
        version: String,
        shape: Value,
        output: Value,
    },
    Result {
        version: String,
        declared: Option<ToolEffect>,
        result: Value,
        #[serde(default)]
        unanswered: bool,
    },
}

pub fn check_json(input: &str) -> Result<String, ContractError> {
    let result = match serde_json::from_str(input).map_err(|_| ContractError::InvalidWire)? {
        Wire::Facts {
            version,
            output_schema,
        } => serde_json::to_string(&output_schema_facts(&version, &output_schema)?),
        Wire::Shape {
            version,
            shape,
            output,
        } => serde_json::to_string(&check_portable_shape(&version, &shape, &output)?),
        Wire::Result {
            version,
            declared,
            result,
            unanswered,
        } => serde_json::to_string(&check_output_result(
            &version, declared, &result, unanswered,
        )?),
    };
    result.map_err(|_| ContractError::InvalidWire)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_versions_do_not_use_current_rules() {
        assert!(matches!(
            output_schema_facts("0.4.0-canary.0", &json!({})),
            Err(ContractError::UnsupportedVersion)
        ));
    }

    #[test]
    fn oversized_expanded_shape_needs_the_host() {
        let schema = json!({
            "anyOf": vec![json!({"$ref": "#/$defs/branch"}); 20],
            "$defs": {"branch": {"type": "object", "description": "example ".repeat(10_000)}}
        });
        assert!(matches!(
            output_schema_facts("0.4.0-canary.1615", &schema),
            Err(ContractError::SchemaNeedsHost)
        ));
    }
}
