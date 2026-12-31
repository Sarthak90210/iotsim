//! Strict Intel HEX loader supporting standard (00/01), extended segment (02),
//! and extended linear (04) records for ATmega328P (32 KiB) and ATmega2560 (256 KiB).

pub fn parse_intel_hex(hex: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    if hex.is_empty() || hex.len() > 1_200_000 {
        return Err("Invalid Intel HEX size".into());
    }
    let mut image = vec![0xFFu8; max_bytes];
    let mut upper: usize = 0;
    let mut saw_data = false;
    let mut saw_eof = false;

    for (line_no, raw) in hex.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let bytes_hex = line
            .strip_prefix(':')
            .ok_or_else(|| format!("HEX line {} missing ':'", line_no + 1))?;
        if bytes_hex.len() < 10 || bytes_hex.len() % 2 != 0 {
            return Err(format!("HEX line {} invalid length", line_no + 1));
        }
        let mut row = Vec::with_capacity(bytes_hex.len() / 2);
        let mut sum: u8 = 0;
        let raw_bytes = bytes_hex.as_bytes();
        for i in (0..raw_bytes.len()).step_by(2) {
            let hi = hex_nibble(raw_bytes[i])
                .ok_or_else(|| format!("HEX line {} bad hex char", line_no + 1))?;
            let lo = hex_nibble(raw_bytes[i + 1])
                .ok_or_else(|| format!("HEX line {} bad hex char", line_no + 1))?;
            let v = (hi << 4) | lo;
            row.push(v);
            sum = sum.wrapping_add(v);
        }
        let count = row[0] as usize;
        if row.len() != count + 5 {
            return Err(format!("HEX line {} byte count mismatch", line_no + 1));
        }
        if sum != 0 {
            return Err(format!("HEX line {} bad checksum", line_no + 1));
        }
        let addr = ((row[1] as usize) << 8) | (row[2] as usize);
        let rtype = row[3];
        let data = &row[4..4 + count];
        match rtype {
            0x00 => {
                let full = upper.checked_add(addr).ok_or("HEX address overflow")?;
                let end = full.checked_add(count).ok_or("HEX range overflow")?;
                if end > max_bytes {
                    return Err(format!(
                        "HEX data {full:#x}..{end:#x} exceeds flash size {max_bytes:#x}"
                    ));
                }
                image[full..end].copy_from_slice(data);
                if count > 0 {
                    saw_data = true;
                }
            }
            0x01 => {
                saw_eof = true;
                break;
            }
            0x02 => {
                if count != 2 {
                    return Err(format!("HEX line {} bad extended segment length", line_no + 1));
                }
                upper = (((data[0] as usize) << 8) | (data[1] as usize)) << 4;
            }
            0x03 => {
                // Start segment address (ignored; AVR starts at reset vector).
            }
            0x04 => {
                if count != 2 {
                    return Err(format!("HEX line {} bad extended linear length", line_no + 1));
                }
                upper = (((data[0] as usize) << 8) | (data[1] as usize)) << 16;
            }
            0x05 => {
                // Start linear address (ignored).
            }
            _ => return Err(format!("HEX line {} unsupported record type {rtype:#04x}", line_no + 1)),
        }
    }

    if !saw_data || !saw_eof {
        return Err("Incomplete Intel HEX image".into());
    }
    Ok(image)
}

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
