"""Whole-sequence anonymous IDF1; no Minecraft name correctness claim.

Independent implementation of Ristani et al.2016 §3.3–3.4, equations3–11.
Research and adaptation: docs/research/2026-10-15-trajectory-identity-metrics.md.
"""
import math
from identity_state import minimum_assignment


def trajectories(rows):
    """Rows are (identity, frame, x, z), one observation per ID/frame."""
    result = {}
    for identity, frame, x, z in rows:
        if identity is None or not all(math.isfinite(v) for v in (x, z)):
            raise ValueError('Finite position and explicit trajectory ID required')
        samples = result.setdefault(identity, {})
        if frame in samples:
            raise ValueError('Duplicate trajectory ID within a frame')
        samples[frame] = (x, z)
    return result


def identity_metrics(truth_rows, prediction_rows, radius):
    if not math.isfinite(radius) or radius <= 0:
        raise ValueError('Positive finite radius required')
    truth = trajectories(truth_rows); pred = trajectories(prediction_rows)
    truth_ids = list(truth); pred_ids = list(pred)
    # Total detections are fixed. Minimizing FN+FP equals maximizing valid
    # shared frames globally, with one trajectory-to-trajectory assignment.
    overlaps = [[sum(math.dist(truth[t][f], pred[p][f]) <= radius
                     for f in truth[t].keys() & pred[p].keys())
                 for p in pred_ids] for t in truth_ids]
    costs = [[-n for n in row]+[0]*len(truth_ids) for row in overlaps]
    columns = minimum_assignment(costs)
    matches = [(i, j) for i, j in enumerate(columns) if j < len(pred_ids) and overlaps[i][j] > 0]
    tp = sum(overlaps[i][j] for i, j in matches)
    total_truth = sum(map(len, truth.values())); total_pred = sum(map(len, pred.values()))
    fp = total_pred-tp; fn = total_truth-tp
    return dict(idtp=tp, idfp=fp, idfn=fn, idp=round(tp/max(1, total_pred), 6),
        idr=round(tp/max(1, total_truth), 6), idf1=round(2*tp/max(1, total_truth+total_pred), 6),
        truthDetections=total_truth, predictionDetections=total_pred,
        truthTrajectories=len(truth), predictionTrajectories=len(pred),
        mapping=[dict(truthId=truth_ids[i], predictionId=pred_ids[j], matchedFrames=overlaps[i][j]) for i, j in matches],
        pairCostRows=len(truth), pairCostColumns=len(pred)+len(truth),
        nominalInt64CostPayloadBytes=8*len(truth)*(len(pred)+len(truth)))
