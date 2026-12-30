use std::env;
use std::fs;
use std::path::PathBuf;
use std::time::Instant;

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn read_wav_pcm16_mono_16k(path: &PathBuf) -> Result<Vec<f32>, String> {
    let bytes = fs::read(path).map_err(|e| format!("read wav failed: {e}"))?;
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("invalid WAV header (expected RIFF/WAVE)".into());
    }
    let mut pos = 12usize;
    let mut channels: u16 = 0;
    let mut sample_rate: u32 = 0;
    let mut bits_per_sample: u16 = 0;
    let mut audio_format: u16 = 0;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]]) as usize;
        pos += 8;
        if pos + size > bytes.len() {
            if id == b"data" {
                data_slice = Some(&bytes[pos..]);
                break;
            }
            return Err("truncated WAV chunk".into());
        }
        let body = &bytes[pos..pos + size];
        if id == b"fmt " && body.len() >= 16 {
            audio_format = u16::from_le_bytes([body[0], body[1]]);
            channels = u16::from_le_bytes([body[2], body[3]]);
            sample_rate = u32::from_le_bytes([body[4], body[5], body[6], body[7]]);
            bits_per_sample = u16::from_le_bytes([body[14], body[15]]);
        } else if id == b"data" {
            data_slice = Some(body);
            break;
        }
        pos += size + (size & 1);
    }

    if audio_format != 1 || bits_per_sample != 16 {
        return Err(format!("expected PCM16 WAV, got format={audio_format} bits={bits_per_sample}"));
    }
    if sample_rate != tinyasr::SAMPLE_RATE {
        return Err(format!("expected {} Hz WAV, got {sample_rate} Hz", tinyasr::SAMPLE_RATE));
    }
    let data = data_slice.ok_or_else(|| "WAV missing data chunk".to_string())?;
    let ch = channels.max(1) as usize;
    let frame_bytes = 2 * ch;
    let n_frames = data.len() / frame_bytes;
    let mut pcm = Vec::with_capacity(n_frames);
    for i in 0..n_frames {
        let base = i * frame_bytes;
        let mut sum = 0.0f32;
        for c in 0..ch {
            let off = base + c * 2;
            let sample = i16::from_le_bytes([data[off], data[off + 1]]);
            sum += sample as f32 / 32768.0;
        }
        pcm.push((sum / ch as f32).clamp(-1.0, 1.0));
    }
    Ok(pcm)
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut wav_path: Option<PathBuf> = None;
    let mut asr_path: Option<PathBuf> = None;
    let mut vad_path: Option<PathBuf> = None;
    let mut para_path: Option<PathBuf> = None;
    let mut lang = String::from("vi");
    let mut threads: usize = 4;
    let mut beam: usize = tinyasr::DEFAULT_BEAM;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--wav" if i + 1 < args.len() => { wav_path = Some(PathBuf::from(&args[i + 1])); i += 2; }
            "--asr" if i + 1 < args.len() => { asr_path = Some(PathBuf::from(&args[i + 1])); i += 2; }
            "--vad" if i + 1 < args.len() => { vad_path = Some(PathBuf::from(&args[i + 1])); i += 2; }
            "--para" if i + 1 < args.len() => { para_path = Some(PathBuf::from(&args[i + 1])); i += 2; }
            "--lang" if i + 1 < args.len() => { lang = args[i + 1].clone(); i += 2; }
            "--threads" if i + 1 < args.len() => { threads = args[i + 1].parse().unwrap_or(4).max(1); i += 2; }
            "--beam" if i + 1 < args.len() => { beam = args[i + 1].parse().unwrap_or(tinyasr::DEFAULT_BEAM).max(1); i += 2; }
            "--version" => {
                println!("{{\"ok\":true,\"tinyasrVersion\":{},\"cli\":\"0.1.0\"}}", tinyasr::version());
                return;
            }
            _ => { i += 1; }
        }
    }

    let (Some(wav_path), Some(asr_path), Some(vad_path)) = (wav_path, asr_path, vad_path) else {
        eprintln!("{{\"ok\":false,\"error\":\"Usage: tinyasr-cli --wav <file.wav> --asr <vi.tzf> --vad <silero_vad.onnx> [--para <tinypar.tpar>] [--lang vi] [--threads 4] [--beam 4]\"}}");
        std::process::exit(2);
    };

    let t0 = Instant::now();
    let pcm = match read_wav_pcm16_mono_16k(&wav_path) {
        Ok(p) => p,
        Err(e) => {
            println!("{{\"ok\":false,\"error\":\"{}\"}}", json_escape(&e));
            std::process::exit(1);
        }
    };
    let duration_sec = pcm.len() as f64 / tinyasr::SAMPLE_RATE as f64;

    let mut models = match tinyasr::Models::load_file(&asr_path, &vad_path) {
        Ok(m) => m,
        Err(e) => {
            println!("{{\"ok\":false,\"error\":\"load model failed: {}\"}}", json_escape(e));
            std::process::exit(1);
        }
    };
    if let Some(ref pp) = para_path {
        if pp.exists() {
            let _ = models.set_para_file(Some(pp));
        }
    }
    models.set_threads(threads);

    let mut tr = match tinyasr::Transcription::new(&models, &lang, beam) {
        Ok(t) => t,
        Err(e) => {
            println!("{{\"ok\":false,\"error\":\"init transcription failed: {}\"}}", json_escape(&e));
            std::process::exit(1);
        }
    };

    // Feed audio in 1-second chunks to keep RAM tiny on long calls
    let chunk_size = tinyasr::SAMPLE_RATE as usize;
    let mut full_text = String::new();
    let mut segments: Vec<(f32, f32, String)> = Vec::new();

    let mut drain_piece = |words: Vec<tinyasr::Word>| {
        if words.is_empty() { return; }
        let start = words.first().map(|w| w.start).unwrap_or(0.0);
        let end = words.last().map(|w| w.end).unwrap_or(start);
        let mut piece = String::new();
        for w in &words {
            if w.join {
                piece.push_str(&w.text);
            } else {
                if !piece.is_empty() && !piece.ends_with('\n') && !w.text.starts_with('\n') {
                    piece.push(' ');
                }
                piece.push_str(&w.text);
            }
        }
        let trimmed = piece.trim().to_string();
        if !trimmed.is_empty() {
            if !full_text.is_empty() {
                full_text.push(if trimmed.starts_with('\n') { ' ' } else { '\n' });
            }
            full_text.push_str(&trimmed);
            segments.push((start, end, trimmed));
        }
    };

    for chunk in pcm.chunks(chunk_size) {
        tr.push(chunk);
        while let Some(words) = tr.next() {
            drain_piece(words);
        }
    }
    tr.finish();
    while let Some(words) = tr.next() {
        drain_piece(words);
    }

    let elapsed_sec = t0.elapsed().as_secs_f64();
    let rtf = if elapsed_sec > 0.0 { duration_sec / elapsed_sec } else { 0.0 };

    let mut json = String::with_capacity(full_text.len() + segments.len() * 48 + 160);
    json.push_str("{\"ok\":true,\"lang\":\"");
    json.push_str(&json_escape(&lang));
    json.push_str(&format!(
        "\",\"durationSec\":{duration_sec:.2},\"elapsedSec\":{elapsed_sec:.2},\"realtimeFactor\":{rtf:.1},\"text\":\""
    ));
    json.push_str(&json_escape(full_text.trim()));
    json.push_str("\",\"segments\":[");
    for (idx, (s, e, t)) in segments.iter().enumerate() {
        if idx > 0 { json.push(','); }
        json.push_str(&format!("{{\"start\":{s:.2},\"end\":{e:.2},\"text\":\"{}\"}}", json_escape(t)));
    }
    json.push_str("]}");
    println!("{json}");
}
