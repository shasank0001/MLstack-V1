"""Fast bounded dataset inspector for `mlctl inspect`.

Zero required third-party dependencies for CSV, TSV, JSON, JSONL, TXT, and NPY/NPZ.
Uses optional pyarrow/pandas when installed for Parquet/Feather.
Always emits compact JSON (<300 tokens) on stdout.
"""
import csv
import json
import math
import os
import struct
import sys
import zipfile
from collections import Counter
from pathlib import Path

MAX_SCAN_ROWS = 50_000
MAX_CARD_TRACK = 10_000
MAX_CELL_CHARS = 32
MAX_SAMPLE_ROWS = 3
LABEL_CANDIDATES = ("label", "target", "class", "y", "category", "sentiment", "outcome")


def trunc(val, limit=MAX_CELL_CHARS):
    if val is None:
        return None
    if isinstance(val, (int, float, bool)):
        if isinstance(val, float) and not math.isfinite(val):
            return str(val)
        return val
    s = str(val).replace("\n", "\\n").replace("\r", "")
    return s if len(s) <= limit else s[: limit - 1] + "…"


def infer_dtype(samples):
    seen_int = False
    seen_float = False
    seen_bool = False
    seen_str = False
    for raw in samples:
        if raw is None:
            continue
        if isinstance(raw, bool):
            seen_bool = True
            continue
        if isinstance(raw, int):
            seen_int = True
            continue
        if isinstance(raw, float):
            seen_float = True
            continue
        s = str(raw).strip()
        if not s:
            continue
        low = s.lower()
        if low in ("true", "false"):
            seen_bool = True
            continue
        try:
            int(s)
            seen_int = True
            continue
        except ValueError:
            pass
        try:
            v = float(s)
            if math.isfinite(v):
                seen_float = True
                continue
        except ValueError:
            pass
        seen_str = True
    if seen_str:
        return "str"
    if seen_float or (seen_int and seen_float):
        return "float"
    if seen_int and not seen_bool:
        return "int"
    if seen_bool and not seen_int:
        return "bool"
    if seen_int or seen_bool:
        return "mixed"
    return "null"


def is_null(val):
    if val is None:
        return True
    if isinstance(val, float) and math.isnan(val):
        return True
    if isinstance(val, str) and val.strip() in ("", "null", "NULL", "None", "NA", "N/A", "nan", "NaN"):
        return True
    return False


def pick_label_col(headers, label_col, stats):
    if label_col and label_col in headers:
        return label_col
    lower_map = {h.lower(): h for h in headers}
    for cand in LABEL_CANDIDATES:
        if cand in lower_map:
            return lower_map[cand]
    # Fallback: last column if low cardinality (2..20)
    if headers:
        last = headers[-1]
        card = stats[last]["card"]
        if 2 <= card <= 20:
            return last
    return None


def select_shown_headers(headers, label_col, max_cols):
    shown = list(headers[:max_cols])
    if label_col and label_col in headers and label_col not in shown:
        if shown:
            shown[-1] = label_col
        else:
            shown.append(label_col)
    return shown


def summarize_tabular(path: Path, fmt: str, rows_iter, headers, size_bytes: int, label_col=None, max_cols=16):
    headers = list(headers)
    shown_headers = select_shown_headers(headers, label_col, max_cols)
    omitted_cols = max(0, len(headers) - len(shown_headers))

    nulls = {h: 0 for h in shown_headers}
    uniques = {h: set() for h in shown_headers}
    card_capped = {h: False for h in shown_headers}
    type_samples = {h: [] for h in shown_headers}
    counters = {h: Counter() for h in shown_headers}
    sample_rows = []
    scanned = 0
    estimated_rows = False
    est_bytes_per_row = 0
    mem_bytes = 0

    for row in rows_iter:
        scanned += 1
        if len(sample_rows) < MAX_SAMPLE_ROWS:
            sample_rows.append({h: trunc(row.get(h)) for h in shown_headers[:8]})
        row_mem = 0
        for h in shown_headers:
            v = row.get(h)
            if is_null(v):
                nulls[h] += 1
                row_mem += 8
            else:
                if len(type_samples[h]) < 64:
                    type_samples[h].append(v)
                sv = str(v)
                row_mem += max(8, len(sv) + 16)
                if not card_capped[h]:
                    if len(uniques[h]) < MAX_CARD_TRACK:
                        uniques[h].add(sv)
                        if len(counters[h]) < 64 or sv in counters[h]:
                            counters[h][sv] += 1
                    else:
                        card_capped[h] = True
        mem_bytes += row_mem
        if scanned >= MAX_SCAN_ROWS:
            estimated_rows = True
            break

    total_rows = scanned
    if estimated_rows and scanned > 0:
        # Rough line-based byte estimate from average scanned row size
        avg_disk = max(1, (mem_bytes // scanned) // 2)
        total_rows = max(scanned, int(size_bytes / avg_disk))
        mem_est = int((mem_bytes / scanned) * total_rows)
    else:
        mem_est = mem_bytes

    col_meta = {}
    schema = []
    for h in shown_headers:
        dtype = infer_dtype(type_samples[h])
        card = len(uniques[h])
        col_meta[h] = {"card": card, "capped": card_capped[h]}
        schema.append({
            "col": trunc(h, 24),
            "dtype": dtype,
            "nulls": nulls[h],
            "card": f"{card}+" if card_capped[h] else card,
        })

    chosen_label = pick_label_col(shown_headers, label_col, col_meta)
    class_balance = None
    if chosen_label and not col_meta[chosen_label]["capped"]:
        c = counters[chosen_label]
        non_null = sum(c.values())
        if non_null > 0 and 1 <= len(c) <= 50:
            top = [[trunc(k, 20), cnt, round(cnt / non_null, 3)] for k, cnt in c.most_common(6)]
            class_balance = {
                "col": chosen_label,
                "classes": len(c),
                "top": top,
            }

    out = {
        "format": fmt,
        "file": path.name,
        "size_bytes": size_bytes,
        "rows": total_rows,
        "rows_estimated": estimated_rows,
        "mem_est_bytes": mem_est,
        "cols": len(headers),
        "schema": schema,
        "class_balance": class_balance,
        "samples": sample_rows,
    }
    if omitted_cols:
        out["omitted_cols"] = omitted_cols
    return out


def inspect_csv(path: Path, size_bytes: int, delimiter: str, fmt: str, label_col=None, max_cols=16):
    with open(path, "r", encoding="utf-8", errors="replace", newline="") as fh:
        reader = csv.DictReader(fh, delimiter=delimiter)
        headers = reader.fieldnames or []
        return summarize_tabular(path, fmt, reader, headers, size_bytes, label_col=label_col, max_cols=max_cols)


def inspect_jsonl(path: Path, size_bytes: int, label_col=None, max_cols=16):
    headers = []
    header_set = set()
    buffered = []
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        for i, line in enumerate(fh):
            s = line.strip()
            if not s:
                continue
            obj = json.loads(s)
            if isinstance(obj, dict):
                for k in obj.keys():
                    if k not in header_set:
                        header_set.add(k)
                        headers.append(k)
                buffered.append(obj)
            else:
                if "value" not in header_set:
                    header_set.add("value")
                    headers.append("value")
                buffered.append({"value": obj})
            if len(buffered) >= MAX_SCAN_ROWS:
                break
    res = summarize_tabular(path, "jsonl", iter(buffered), headers, size_bytes, label_col=label_col, max_cols=max_cols)
    if len(buffered) >= MAX_SCAN_ROWS:
        res["rows_estimated"] = True
    return res


def inspect_json(path: Path, size_bytes: int, label_col=None, max_cols=16):
    if size_bytes > 32 * 1024 * 1024:
        raise ValueError("JSON file exceeds 32 MiB; convert to JSONL or Parquet for streaming inspection")
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        data = json.load(fh)
    if isinstance(data, list):
        headers = []
        seen = set()
        rows = []
        for item in data[:MAX_SCAN_ROWS]:
            if isinstance(item, dict):
                for k in item.keys():
                    if k not in seen:
                        seen.add(k)
                        headers.append(k)
                rows.append(item)
            else:
                if "value" not in seen:
                    seen.add("value")
                    headers.append("value")
                rows.append({"value": item})
        res = summarize_tabular(path, "json", iter(rows), headers, size_bytes, label_col=label_col, max_cols=max_cols)
        res["rows"] = len(data)
        res["rows_estimated"] = False
        return res
    if isinstance(data, dict):
        keys = list(data.keys())[:max_cols]
        return {
            "format": "json",
            "file": path.name,
            "size_bytes": size_bytes,
            "rows": 1,
            "rows_estimated": False,
            "mem_est_bytes": size_bytes * 2,
            "cols": len(data),
            "schema": [{"col": trunc(k, 24), "dtype": type(data[k]).__name__, "nulls": 1 if data[k] is None else 0, "card": 1} for k in keys],
            "class_balance": None,
            "samples": [{k: trunc(data[k]) for k in keys[:8]}],
        }
    return {
        "format": "json",
        "file": path.name,
        "size_bytes": size_bytes,
        "rows": 1,
        "rows_estimated": False,
        "mem_est_bytes": size_bytes,
        "cols": 1,
        "schema": [{"col": "root", "dtype": type(data).__name__, "nulls": 0, "card": 1}],
        "class_balance": None,
        "samples": [{"root": trunc(data)}],
    }


def inspect_text(path: Path, size_bytes: int):
    lines = 0
    empty = 0
    chars = 0
    vocab = set()
    samples = []
    estimated = False
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            lines += 1
            s = line.rstrip("\r\n")
            if not s:
                empty += 1
            chars += len(s)
            if len(vocab) < 2048:
                vocab.update(s)
            if len(samples) < MAX_SAMPLE_ROWS and s:
                samples.append({"line": lines, "text": trunc(s, 48)})
            if lines >= MAX_SCAN_ROWS:
                estimated = True
                break
    total_lines = lines
    if estimated and chars > 0:
        avg_line = max(1, chars / lines)
        total_lines = max(lines, int(size_bytes / avg_line))
    return {
        "format": "text",
        "file": path.name,
        "size_bytes": size_bytes,
        "rows": total_lines,
        "rows_estimated": estimated,
        "mem_est_bytes": size_bytes,
        "cols": 1,
        "schema": [{"col": "text", "dtype": "str", "nulls": empty, "card": f"vocab:{len(vocab)}"}],
        "class_balance": None,
        "samples": samples,
    }


def inspect_npy(path: Path, size_bytes: int):
    with open(path, "rb") as fh:
        magic = fh.read(6)
        if magic != b"\x93NUMPY":
            raise ValueError("Invalid .npy magic header")
        major, minor = struct.unpack("<BB", fh.read(2))
        hdr_len = struct.unpack("<H", fh.read(2))[0] if major == 1 else struct.unpack("<I", fh.read(4))[0]
        header = fh.read(hdr_len).decode("latin1").strip()
    return {
        "format": "npy",
        "file": path.name,
        "size_bytes": size_bytes,
        "rows": None,
        "rows_estimated": False,
        "mem_est_bytes": max(0, size_bytes - hdr_len - 10),
        "cols": 1,
        "schema": [{"col": "tensor", "dtype": trunc(header, 64), "nulls": 0, "card": 1}],
        "class_balance": None,
        "samples": [],
    }


def inspect_parquet(path: Path, size_bytes: int, label_col=None, max_cols=16):
    try:
        import pyarrow.parquet as pq
    except ImportError as exc:
        raise RuntimeError("Inspecting .parquet requires pyarrow in MLStack's Python environment") from exc
    pf = pq.ParquetFile(path)
    total_rows = pf.metadata.num_rows
    headers = pf.schema_arrow.names
    shown_headers = select_shown_headers(headers, label_col, max_cols)
    table = pf.read_row_group(0, columns=shown_headers) if pf.num_row_groups > 0 else pf.read(columns=shown_headers)
    rows = table.slice(0, MAX_SCAN_ROWS).to_pylist()
    res = summarize_tabular(path, "parquet", iter(rows), headers, size_bytes, label_col=label_col, max_cols=max_cols)
    res["rows"] = total_rows
    res["rows_estimated"] = len(rows) < total_rows
    return res


def main(req: dict):
    target = Path(req["path"]).resolve()
    if not target.is_file():
        raise ValueError(f"Target is not a regular file: {target}")
    size_bytes = target.stat().st_size
    ext = target.suffix.lower()
    label_col = req.get("label_column")
    max_cols = int(req.get("max_columns", 16))

    if ext == ".csv":
        return inspect_csv(target, size_bytes, ",", "csv", label_col, max_cols)
    if ext == ".tsv":
        return inspect_csv(target, size_bytes, "\t", "tsv", label_col, max_cols)
    if ext in (".jsonl", ".ndjson"):
        return inspect_jsonl(target, size_bytes, label_col, max_cols)
    if ext == ".json":
        return inspect_json(target, size_bytes, label_col, max_cols)
    if ext == ".parquet":
        return inspect_parquet(target, size_bytes, label_col, max_cols)
    if ext == ".npy":
        return inspect_npy(target, size_bytes)
    if ext == ".npz":
        with zipfile.ZipFile(target, "r") as zf:
            names = zf.namelist()[:max_cols]
        return {
            "format": "npz",
            "file": target.name,
            "size_bytes": size_bytes,
            "rows": len(names),
            "rows_estimated": False,
            "mem_est_bytes": size_bytes,
            "cols": len(names),
            "schema": [{"col": trunc(n, 24), "dtype": "ndarray", "nulls": 0, "card": 1} for n in names],
            "class_balance": None,
            "samples": [],
        }
    return inspect_text(target, size_bytes)


if __name__ == "__main__":
    try:
        request = json.load(sys.stdin)
        result = main(request)
        print(json.dumps(result, allow_nan=False))
    except Exception as err:
        print(json.dumps({"error": str(err)}))
        sys.exit(1)
