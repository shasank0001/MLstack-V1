"""Zero-dependency MLStack streaming metrics logger.

Usage (3-line PyTorch onboarding):
    from mlstack_log import log
    log(step=epoch, train_loss=loss.item(), val_acc=acc)
"""
import json
import math
import os
import time


def _default_path() -> str:
    if os.environ.get("MLSTACK_METRICS_JSONL_PATH"):
        return os.environ["MLSTACK_METRICS_JSONL_PATH"]
    path = os.environ.get("MLSTACK_METRICS_PATH", "metrics.jsonl")
    return path[:-5] + ".jsonl" if path.endswith(".json") else path


def log(step: int, metrics: dict | None = None, *, path: str | None = None, **kwargs: float) -> None:
    if isinstance(step, bool) or not isinstance(step, int) or step < 0:
        raise ValueError(f"step must be a nonnegative integer (got {step!r})")
    values = {**(metrics or {}), **kwargs}
    ts = int(time.time() * 1000)
    lines: list[str] = []
    for name, val in values.items():
        num = float(val)
        if not math.isfinite(num):
            raise ValueError(f"Metric {name!r} at step {step} is not finite: {val!r}")
        lines.append(json.dumps({"name": str(name), "value": num, "step": step, "timestamp": ts}) + "\n")
    if not lines:
        return
    target = path or _default_path()
    os.makedirs(os.path.dirname(os.path.abspath(target)), exist_ok=True)
    with open(target, "a", encoding="utf-8") as fh:
        fh.writelines(lines)
        fh.flush()
