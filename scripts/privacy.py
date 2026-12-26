"""
Shared privacy rules for the two build scripts.

Pay data must never leave this step at facility or person level: many surveyed
facilities have a single oxygen technician, and state + bed count is often
enough to recognise a facility. Only pooled, rounded medians may be written out.
"""
import statistics as st

MIN_POOL = 5       # fewest facilities a pooled pay figure may rest on
PAY_ROUNDING = 500  # pooled pay is rounded to the nearest Rs 500


def _rounded_median(values):
    return int(st.median(values) / PAY_ROUNDING + 0.5) * PAY_ROUNDING


def pooled_pay(state_values, national_values):
    """
    Pooled monthly pay for one state: (value, basis).

    Uses the state's own rounded median when at least MIN_POOL facilities
    contribute, otherwise the national one. Returns (None, None) when even the
    national pool is too small to publish.
    """
    if len(state_values) >= MIN_POOL:
        return _rounded_median(state_values), "state"
    if len(national_values) >= MIN_POOL:
        return _rounded_median(national_values), "national"
    return None, None
