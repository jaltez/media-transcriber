/**
 * Python helpers shared by the embedded transcription scripts. NeMo and
 * transcribe.cpp both return word-level times, and every script turns them
 * into the same subtitle cues: at most 7 s long, split at gaps of 0.7 s or
 * more. Items may be dicts or objects; times are seconds.
 */
export const CUE_HELPERS_PY = `
def as_float(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0

def item_field(item, name, default=""):
    if isinstance(item, dict):
        return item.get(name, default)
    return getattr(item, name, default)

def group_words(words, max_cue_seconds=7.0, max_gap_seconds=0.7):
    cues = []
    current = None
    for item in words or []:
        token = str(item_field(item, "word") or item_field(item, "text") or "").strip()
        if not token:
            continue
        start = as_float(item_field(item, "start", 0))
        end = as_float(item_field(item, "end", 0))
        if current is None or (start - current["end"]) > max_gap_seconds or (end - current["start"]) > max_cue_seconds:
            if current:
                cues.append(current)
            current = {"start": start, "end": end, "text": token}
        else:
            current["end"] = end
            current["text"] += " " + token
    if current:
        cues.append(current)
    return cues
`.trim();
