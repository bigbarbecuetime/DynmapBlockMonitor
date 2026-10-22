/* Selective abstention experiment. Research/QA protocol:
   docs/research/2026-10-18-render-delay-assignment-experiment.md.
   This does not estimate a true block-action time or create a new assignment. */
(function (DV) {
  "use strict";
  function apply(tracks,model,policy) {
    if (!policy || policy === "baseline") return tracks;
    var budget = policy === "guard60" ? 60000 : policy === "guard120" ? 120000 :
      Math.max(60000,model.renderDelayMs || 0,model.delayEdges && model.delayEdges.p75 || 0,model.queueDrain && model.queueDrain.p50 || 0);
    var edges = new Map();
    (model.transitions || []).forEach(function (e) {
      if (!e.player || e.type !== "join" && e.type !== "leave") return;
      if (!edges.has(e.player)) edges.set(e.player,[]);
      edges.get(e.player).push(e.ms);
    });
    tracks.forEach(function (tr) {
      if (!tr.player || tr.pinnedBy || !tr.points.length) return;
      var boundaries = edges.get(tr.player) || [];
      var confined = tr.points.every(function (p) {
        return boundaries.some(function (time) { return p.ms >= time - 60000 && p.ms <= time + budget; });
      });
      if (!confined) return;
      tr.delayCandidate = tr.player; tr.player = null; tr.confident = false;
      tr.renderBoundaryUncertain = true; tr.renderBoundaryBudgetMs = budget;
      tr.attribution = "Unassigned: render timing overlaps a join/leave boundary; the tile update does not identify its actor.";
    });
    return tracks;
  }
  DV.identityDelay = {apply:apply};
})(window.DV);
