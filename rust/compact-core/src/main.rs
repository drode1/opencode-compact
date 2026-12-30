#![forbid(unsafe_code)]

use compact_core::{
    UsageMeasurement, compact_id, idle_eligible, stage_continuation_id, stage_eligible,
    stage_growth_required, window_threshold,
};
use std::io::{self, BufRead, Write};

const PROTOCOL: &str = "v1";
const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn main() {
    let stdin = io::stdin();
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    for line in stdin.lock().lines() {
        let response = match line {
            Ok(line) => handle_request(&line),
            Err(_) => error_response("invalid UTF-8 request"),
        };
        let _ = writeln!(stdout, "{response}");
        let _ = stdout.flush();
    }
}

fn handle_request(line: &str) -> String {
    let mut fields = line.split('\t');
    if fields.next() != Some(PROTOCOL) {
        return error_response("unsupported protocol");
    }
    let Some(command) = fields.next() else {
        return error_response("missing command");
    };
    match command {
        "ping" => {
            if fields.next().is_some() {
                error_response("unexpected ping fields")
            } else {
                ok_response(&["ready"])
            }
        }
        "policy" => policy(fields),
        "compact-id" => id(fields, false),
        "stage-continuation-id" => id(fields, true),
        _ => error_response("unsupported command"),
    }
}

fn policy<'a>(mut fields: impl Iterator<Item = &'a str>) -> String {
    let Some(used) = parse_optional_u64(fields.next()) else {
        return error_response("invalid used value");
    };
    let Some(window) = parse_optional_u64(fields.next()) else {
        return error_response("invalid window value");
    };
    let Some(baseline) = parse_u64(fields.next()) else {
        return error_response("invalid baseline value");
    };
    let Some(retry_after) = parse_optional_u64(fields.next()) else {
        return error_response("invalid retry value");
    };
    if fields.next().is_some() {
        return error_response("unexpected policy fields");
    }

    let measurement = UsageMeasurement {
        used,
        window,
        baseline,
        retry_after,
    };
    let valid = matches!((used, window), (Some(_), Some(window)) if window > 0);
    let used_threshold = window.map(|value| window_threshold(value, 30)).unwrap_or(0);
    let idle_threshold = window.map(|value| window_threshold(value, 55)).unwrap_or(0);
    let growth = window.map(stage_growth_required).unwrap_or(0);
    ok_response(&[
        if valid && idle_eligible(measurement) {
            "1"
        } else {
            "0"
        },
        if valid && stage_eligible(measurement) {
            "1"
        } else {
            "0"
        },
        &idle_threshold.to_string(),
        &used_threshold.to_string(),
        &growth.to_string(),
    ])
}

fn id<'a>(mut fields: impl Iterator<Item = &'a str>, continuation: bool) -> String {
    let Some(encoded_session) = fields.next() else {
        return error_response("missing session ID");
    };
    let Some(generation) = parse_u64(fields.next()) else {
        return error_response("invalid generation");
    };
    if continuation {
        if fields.next().is_some() {
            return error_response("unexpected continuation ID fields");
        }
        let Ok(session) = decode_text(encoded_session) else {
            return error_response("invalid session ID encoding");
        };
        return ok_response(&[&encode_base64(
            stage_continuation_id(&session, generation).as_bytes(),
        )]);
    }
    let Some(attempt) = parse_u64(fields.next()) else {
        return error_response("invalid attempt");
    };
    if fields.next().is_some() {
        return error_response("unexpected compact ID fields");
    }
    let Ok(session) = decode_text(encoded_session) else {
        return error_response("invalid session ID encoding");
    };
    ok_response(&[&encode_base64(
        compact_id(&session, generation, attempt).as_bytes(),
    )])
}

fn parse_optional_u64(value: Option<&str>) -> Option<Option<u64>> {
    let value = value?;
    if value == "-" {
        Some(None)
    } else {
        value.parse::<u64>().ok().map(Some)
    }
}

fn parse_u64(value: Option<&str>) -> Option<u64> {
    value?.parse::<u64>().ok()
}

fn ok_response(fields: &[&str]) -> String {
    format!("{PROTOCOL}\tok\t{}", fields.join("\t"))
}

fn error_response(message: &str) -> String {
    format!("{PROTOCOL}\terror\t{}", encode_base64(message.as_bytes()))
}

fn decode_text(value: &str) -> Result<String, ()> {
    String::from_utf8(decode_base64(value).ok_or(())?).map_err(|_| ())
}

fn encode_base64(bytes: &[u8]) -> String {
    let mut output = String::new();
    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        output.push(BASE64[(first >> 2) as usize] as char);
        output.push(
            BASE64[((first & 0b11) << 4 | chunk.get(1).copied().unwrap_or(0) >> 4) as usize]
                as char,
        );
        if let Some(second) = chunk.get(1) {
            output.push(
                BASE64[((second & 0b1111) << 2 | chunk.get(2).copied().unwrap_or(0) >> 6) as usize]
                    as char,
            );
        } else {
            output.push('=');
        }
        if let Some(third) = chunk.get(2) {
            output.push(BASE64[(third & 0b111111) as usize] as char);
        } else {
            output.push('=');
        }
    }
    output
}

fn decode_base64(value: &str) -> Option<Vec<u8>> {
    if value.is_empty() || !value.len().is_multiple_of(4) {
        return if value.is_empty() {
            Some(Vec::new())
        } else {
            None
        };
    }
    let mut output = Vec::new();
    for (index, chunk) in value.as_bytes().chunks(4).enumerate() {
        let last = index + 1 == value.len() / 4;
        let first = base64_value(chunk[0])?;
        let second = base64_value(chunk[1])?;
        let third = if chunk[2] == b'=' {
            if chunk[3] != b'=' || !last {
                return None;
            }
            None
        } else {
            Some(base64_value(chunk[2])?)
        };
        let fourth = if chunk[3] == b'=' {
            if !last {
                return None;
            }
            None
        } else {
            Some(base64_value(chunk[3])?)
        };
        output.push(first << 2 | second >> 4);
        if let Some(third) = third {
            output.push(second << 4 | third >> 2);
            if let Some(fourth) = fourth {
                output.push(third << 6 | fourth);
            }
        }
    }
    Some(output)
}

fn base64_value(value: u8) -> Option<u8> {
    BASE64
        .iter()
        .position(|item| *item == value)
        .map(|value| value as u8)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_response_uses_rust_core_boundaries() {
        let response = handle_request("v1\tpolicy\t5500\t10000\t0\t-");
        assert_eq!(response, "v1\tok\t1\t1\t5500\t3000\t1500");
    }

    #[test]
    fn id_response_round_trips_session_text() {
        let response = handle_request(&format!(
            "v1\tcompact-id\t{}\t4\t2",
            encode_base64("a😀b".as_bytes())
        ));
        assert_eq!(
            decode_base64(response.split('\t').nth(2).unwrap()).unwrap(),
            b"msg_compactauto_a__b_g4_a2"
        );
    }
}
