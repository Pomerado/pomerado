#![forbid(unsafe_code)]

const LF: u16 = b'\n' as u16;
const CONTEXT_LINES: usize = 3;
const MAX_EDITS: usize = 1_000;

type Line<'a> = &'a [u16];

fn lines_of(text: &[u16]) -> Vec<Line<'_>> {
    text.split_inclusive(|&unit| unit == LF).collect()
}

enum Edit {
    Equal(usize),
    Delete(usize),
    Insert(usize),
}

impl Edit {
    fn consumed(&self) -> (usize, usize) {
        match self {
            Self::Equal(_) => (1, 1),
            Self::Delete(_) => (1, 0),
            Self::Insert(_) => (0, 1),
        }
    }
}

fn edit_script(before: &[Line<'_>], after: &[Line<'_>]) -> Option<Vec<Edit>> {
    let (n, m) = (
        isize::try_from(before.len()).ok()?,
        isize::try_from(after.len()).ok()?,
    );
    let limit = before.len().saturating_add(after.len()).min(MAX_EDITS);
    let offset = limit as isize + 1;
    let mut frontier = vec![0; 2 * limit + 3];
    let mut trace = Vec::new();
    let mut found = None;
    for d in 0..=limit as isize {
        trace.push(frontier[(offset - d - 1) as usize..=(offset + d + 1) as usize].to_vec());
        for k in (-d..=d).step_by(2) {
            let i = (offset + k) as usize;
            let down = k == -d || (k != d && frontier[i - 1] < frontier[i + 1]);
            let mut x = if down {
                frontier[i + 1]
            } else {
                frontier[i - 1] + 1
            };
            let mut y = x - k;
            while x < n && y < m && before[x as usize] == after[y as usize] {
                x += 1;
                y += 1;
            }
            frontier[i] = x;
            if x >= n && y >= m {
                found = Some(d);
                break;
            }
        }
        if found.is_some() {
            break;
        }
    }
    let mut edits = Vec::new();
    let (mut x, mut y) = (n, m);
    for d in (0..=found?).rev() {
        let k = x - y;
        if d == 0 {
            while x > 0 && y > 0 {
                x -= 1;
                y -= 1;
                edits.push(Edit::Equal(y as usize));
            }
            break;
        }
        let at = |diagonal: isize| trace[d as usize][(diagonal + d + 1) as usize];
        let down = k == -d || (k != d && at(k - 1) < at(k + 1));
        let previous_k = if down { k + 1 } else { k - 1 };
        let previous_x = at(previous_k);
        let previous_y = previous_x - previous_k;
        while x > previous_x && y > previous_y {
            x -= 1;
            y -= 1;
            edits.push(Edit::Equal(y as usize));
        }
        if down {
            y -= 1;
            edits.push(Edit::Insert(y as usize));
        } else {
            x -= 1;
            edits.push(Edit::Delete(x as usize));
        }
    }
    edits.reverse();
    Some(edits)
}

fn push_str(output: &mut Vec<u16>, text: &str) {
    output.extend(text.encode_utf16());
}

fn push_line(output: &mut Vec<u16>, prefix: u8, line: Line<'_>) {
    output.push(u16::from(prefix));
    output.extend_from_slice(line);
    if !line.ends_with(&[LF]) {
        push_str(output, "\n\\ No newline at end of file\n");
    }
}

fn range(start: usize, count: usize) -> String {
    match count {
        0 => format!("{},0", start - 1),
        1 => start.to_string(),
        _ => format!("{start},{count}"),
    }
}

fn line_counts(edits: &[Edit]) -> (usize, usize) {
    edits
        .iter()
        .map(Edit::consumed)
        .fold((0, 0), |sum, edit| (sum.0 + edit.0, sum.1 + edit.1))
}

pub fn unified_diff(path: &[u16], before: &[u16], after: &[u16]) -> Option<Vec<u16>> {
    if before == after {
        return Some(Vec::new());
    }
    let before = lines_of(before);
    let after = lines_of(after);
    let edits = edit_script(&before, &after)?;
    let mut hunks: Vec<(usize, usize)> = Vec::new();
    for (index, edit) in edits.iter().enumerate() {
        if matches!(edit, Edit::Equal(_)) {
            continue;
        }
        let start = index.saturating_sub(CONTEXT_LINES);
        let end = edits.len().min(index + CONTEXT_LINES + 1);
        if let Some(last) = hunks.last_mut().filter(|(_, end)| start <= *end) {
            last.1 = last.1.max(end);
        } else {
            hunks.push((start, end));
        }
    }
    let mut output = Vec::new();
    push_str(&mut output, "--- a/");
    output.extend_from_slice(path);
    push_str(&mut output, "\n+++ b/");
    output.extend_from_slice(path);
    output.push(LF);
    let (mut cursor, mut before_start, mut after_start) = (0, 1, 1);
    for (start, end) in hunks {
        let (before_gap, after_gap) = line_counts(&edits[cursor..start]);
        before_start += before_gap;
        after_start += after_gap;
        let (before_count, after_count) = line_counts(&edits[start..end]);
        push_str(
            &mut output,
            &format!(
                "@@ -{} +{} @@\n",
                range(before_start, before_count),
                range(after_start, after_count)
            ),
        );
        for edit in &edits[start..end] {
            match *edit {
                Edit::Equal(index) => push_line(&mut output, b' ', after[index]),
                Edit::Delete(index) => push_line(&mut output, b'-', before[index]),
                Edit::Insert(index) => push_line(&mut output, b'+', after[index]),
            }
        }
        cursor = end;
        before_start += before_count;
        after_start += after_count;
    }
    Some(output)
}
