/* ============================================================================
   panels.js -- the read-out panels. Each function is a pure render: given the
   model and the cursor, build DOM. No panel keeps state of its own, which is
   what makes reverse playback and live appends work without special cases.
   ========================================================================= */

window.DV = window.DV || {};

(function (DV) {
  "use strict";

  var M = DV.model;

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* Build one element from a string. This uses <template> rather than a throwaway
     <div> because the HTML parser enforces table content rules: a bare "<tr>…"
     assigned to div.innerHTML is silently DISCARDED, so firstElementChild comes
     back null and the caller's appendChild throws. Template content is parsed in
     template insertion mode, which accepts table fragments. */
  function el(html) {
    var t = document.createElement("template");
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }

  /* ------------------------------------------------------- players "now" ---- */

  /* The roster and count in force at the cursor. Two separate facts, because the
     server can disagree with itself about them -- so we show the count as the
     headline and say plainly when the name list doesn't back it up. */
  function renderNow(root, model, cursorMs) {
    if (!model) { root.innerHTML = '<div class="empty">No data loaded.</div>'; return; }
    var snap = DV.snapshotAt(model, cursorMs);
    var covered = model.covered(cursorMs);
    var stale = snap ? cursorMs - snap.ms : NaN;

    var parts = [];
    parts.push('<div class="stats">');
    /* snap.online, not snap.count: the names are a floor under the head-count, so
       a sample that lists someone the count leaves out still reads as one player
       online rather than an empty server. */
    parts.push(stat("Players online", !covered ? "&mdash;" : snap ? String(snap.online) : "&mdash;",
      !covered ? "tracker off" : snap ? "as of " + M.fmtTime(snap.ms) : "before first sample"));
    /* The window this counts over can straddle a restart, so state how much of it
       was actually watched. A count over an hour of which we recorded four
       minutes is not the same number as a count over an hour, and printing it
       bare next to "tracker was not running" was the panel contradicting
       itself. */
    var win = Math.max(60000, model.pollMs * 6);
    var lit = tilesInWindow(model, cursorMs, win);
    var offWin = model.uncoveredMs(cursorMs - win, cursorMs);
    parts.push(stat("Tiles changed", String(lit), "in the last " + M.fmtDur(win) +
      (offWin > 1000 ? ", " + M.fmtDur(offWin) + " of it unrecorded" : "")));
    parts.push("</div>");

    if (!covered) {
      parts.push(q("serious", "▲", "Tracker was not running",
        "Nothing was recorded at " + M.fmtStamp(cursorMs) + ". This is missing data, not an empty server." +
        (lit ? " The " + lit + " change" + (lit > 1 ? "s" : "") + " counted above fall in the recorded part of the window, not in this gap." : "")));
    } else if (!snap) {
      parts.push(q("info", "○", "Before the first player sample",
        "The tracker had started but had not yet logged a player snapshot."));
    } else {
      /* A held value is not a stale reading -- it is the answer. players.csv is
         only written when the roster changes, so "no row for 14 minutes" means
         "nobody came or went for 14 minutes", which is information rather than a
         caveat. Say that instead of implying the number is going off. */
      if (isFinite(stale) && stale > Math.max(120000, model.playerPollMs * 6)) {
        /* "Unchanged" only means something if we were watching the whole time.
           A held row on the far side of an outage is not evidence that nobody
           came or went -- it is evidence that nobody was looking. A 15.7h
           tracker outage was being reported as "no one has joined or left in
           14h 4m", with the reassurance that polling was ongoing. */
        var off = model.uncoveredMs(snap.ms, cursorMs);
        if (off > Math.max(model.playerPollMs * 3, 60000)) {
          parts.push(q("serious", "▲", "No roster row for " + M.fmtDur(stale) + ", but the tracker was off for " + M.fmtDur(off),
            "The last row is from " + M.fmtTime(snap.ms) + ", on the far side of a gap in recording. " +
            "Players could have come and gone unseen; the roster shown is the last one observed, not a current reading."));
        } else {
          parts.push(q("good", "✓", "No one has joined or left in " + M.fmtDur(stale),
            "The roster has been unchanged since " + M.fmtTime(snap.ms) +
            ". The tracker is still polling every " + M.fmtDur(model.playerPollMs) +
            "; it only writes a row when the count or the names change."));
        }
      }
      if (snap.truncated) {
        parts.push(q("serious", "⚠", "Roster is incomplete",
          "The server reports " + snap.count + " online but named only " + snap.roster.length +
          ". Server List Ping caps its sample list, so some players cannot be named."));
      }
      if (snap.overfull) {
        parts.push(q("info", "○", "Server count and unique name sample disagree",
          "The server reported " + snap.count + " online and listed " + snap.roster.length +
          " distinct account names. Showing " + snap.online + "; repeated names are counted once. The status response does not explain this disagreement."));
      }
    }

    root.innerHTML = parts.join("");

    if (snap && covered) {
      var r = document.createElement("div");
      r.className = "roster";
      if (!snap.roster.length) {
        r.innerHTML = '<span class="empty" style="padding:0">' +
          (snap.online ? esc(snap.online + " online, none named by the server") : "Nobody online") + "</span>";
      } else {
        snap.roster.forEach(function (n) {
          var p = document.createElement("span");
          p.className = "roster__p";
          p.textContent = n;
          r.appendChild(p);
        });
        if (snap.truncated) {
          var more = document.createElement("span");
          more.className = "roster__p";
          more.style.opacity = "0.7";
          more.textContent = "+" + (snap.online - snap.roster.length) + " unnamed";
          r.appendChild(more);
        }
      }
      root.appendChild(r);
    }
  }

  function stat(k, v, sub) {
    return '<div class="stat"><div class="stat__k">' + k + '</div><div class="stat__v">' + v +
      (sub ? ' <small>' + esc(sub) + "</small>" : "") + "</div></div>";
  }

  function q(sev, icon, title, detail) {
    return '<div class="q q--' + sev + '"><div class="q__icon" aria-hidden="true">' + icon +
      '</div><div><div class="q__title">' + esc(title) + '</div><div class="q__detail">' + detail + "</div></div></div>";
  }

  function tilesInWindow(model, cursorMs, spanMs) {
    var tiles = model.tiles;
    var i = M.lowerBound(tiles, cursorMs - spanMs, "tileMs");
    var n = 0;
    for (; i < tiles.length; i++) { if (tiles[i].tileMs > cursorMs) break; n++; }
    return n;
  }

  /* --------------------------------------------------- joins and leaves ---- */

  /* Every transition is derived by diffing two adjacent snapshots, so each one
     carries whether that diff was trustworthy. An uncertain row says why rather
     than being dropped or presented as fact.

     Interleaved with them are the model's RESUMES -- the boundaries where the
     diff was not taken at all because nobody was watching in between. The feed
     is a record of who came and went, so it has to show where that record
     simply stops and picks up again; without the marker the reader is left to
     infer an outage from an hour with no rows, which is the same mistake the
     rows themselves used to make. */
  function renderTransitions(root, model, t0, t1, cursorMs, onSeek) {
    root.innerHTML = "";
    if (!model) { root.innerHTML = '<div class="empty">No data loaded.</div>'; return 0; }
    /* Up to the CURSOR, not the end of the window: scrubbing should show what
       had happened by that moment, not spoil what happens later in the window. */
    var rows = M.sliceRange(model.transitions, t0, cursorMs);
    var marks = M.sliceRange(model.resumes || [], t0, cursorMs);
    if (!rows.length && !marks.length) {
      root.innerHTML = '<div class="empty">No joins or leaves before the cursor.</div>';
      return 0;
    }
    var all = rows.concat(marks).sort(function (a, b) { return a.ms - b.ms; });
    // Newest first: when following live data the interesting end is the top.
    all.reverse().forEach(function (tr) {
      var item = document.createElement("div");
      item.className = "feed__item";
      if (Math.abs(tr.ms - cursorMs) < Math.max(2000, model.playerPollMs)) item.classList.add("is-cursor");
      if (!tr.type) {
        /* No count-before to show: there is no "before" on this side of the
           gap. The roster is stated instead, because that -- not an arrow -- is
           the whole content of the event. */
        item.innerHTML =
          '<span class="feed__t ts">' + M.fmtTime(tr.ms) + "</span>" +
          '<span class="feed__who" style="font-weight:450;opacity:.85">' +
            (tr.roster.length ? esc(tr.roster.join(", "))
                              : tr.online ? esc(tr.online + " online, none named")
                                          : "nobody online") +
          "</span>" +
          '<span class="feed__tag feed__tag--resume">◆ first seen ' + tr.online + "</span>";
        item.title = M.fmtStamp(tr.ms) + "\nRecording resumes here: " + tr.reason +
          ".\nThis is the roster as first seen on coming back, not people joining. " +
          "Who came or went while the tracker was down is not recorded.";
      } else {
        item.innerHTML =
          '<span class="feed__t ts">' + M.fmtTime(tr.ms) + "</span>" +
          '<span class="feed__who">' + esc(tr.player) +
            (tr.uncertain ? ' <span title="' + esc(tr.reason) + '" style="opacity:.75">?</span>' : "") +
          "</span>" +
          '<span class="feed__tag feed__tag--' + tr.type + '">' +
            (tr.type === "join" ? "▲ join" : "▼ leave") + " " + tr.countBefore + "→" + tr.countAfter +
          "</span>";
        item.title = M.fmtStamp(tr.ms) + (tr.uncertain ? "\nUncertain: " + tr.reason : "");
      }
      item.addEventListener("click", function () { if (onSeek) onSeek(tr.ms); });
      root.appendChild(item);
    });
    return rows.length;
  }

  /* Every polled snapshot as a table -- the non-colour, non-chart route to the
     same series the timeline draws, and the only place you can read the exact
     count/roster pair the server actually returned. */
  function renderSnapshotTable(root, model, t0, t1, cursorMs, onSeek) {
    root.innerHTML = "";
    if (!model) return;
    var rows = M.sliceRange(model.snapshots, t0, cursorMs);
    if (!rows.length) { root.innerHTML = '<div class="empty">No player samples before the cursor.</div>'; return; }
    var t = document.createElement("table");
    t.className = "tbl";
    t.innerHTML = "<thead><tr><th>Time (" + (M.getTimeMode() === "raw" ? "UTC" : "local") +
      ")</th><th class=num>Count</th><th>Named</th></tr></thead>";
    var tb = document.createElement("tbody");
    rows.slice().reverse().slice(0, 400).forEach(function (s) {
      var tr = document.createElement("tr");
      /* The placeholder case is checked first: it also reads as truncated, but
         "capped its sample" and "would not name this one" are different facts. */
      var flag = s.unnamed && s.unnamed.length
                 ? ' <span title="server sent ' + esc(s.unnamed.join(", ")) + ' instead of a username">⚠</span>'
               : s.truncated ? ' <span title="sample capped by server">⚠</span>'
               : s.overfull ? ' <span title="count is below the number of names listed">⚠</span>' : "";
      tr.innerHTML = "<td>" + M.fmtDate(s.ms) + "</td><td class=num>" + s.count + flag + "</td><td>" +
        (s.roster.length ? esc(s.roster.join(", ")) : '<span style="opacity:.55">none</span>') + "</td>";
      if (Math.abs(s.ms - cursorMs) < 1000) tr.style.background = "color-mix(in srgb, var(--series-players) 14%, transparent)";
      tr.style.cursor = "pointer";
      tr.addEventListener("click", function () { if (onSeek) onSeek(s.ms); });
      tb.appendChild(tr);
    });
    t.appendChild(tb);
    root.appendChild(t);
    if (rows.length > 400) root.appendChild(el('<p class="hint">Showing the newest 400 of ' + rows.length + " samples.</p>"));
  }

  /* ------------------------------------------------------- data quality ---- */

  var ICONS = { critical: "✖", serious: "⚠", warning: "⚠", good: "✓", info: "○" };

  function renderQuality(root, model) {
    root.innerHTML = "";
    if (!model) { root.innerHTML = '<div class="empty">No data loaded.</div>'; return; }
    if (!model.quality.length) { root.innerHTML = '<div class="empty">Nothing to report.</div>'; return; }
    model.quality.forEach(function (item) {
      root.appendChild(el(q(item.severity, ICONS[item.severity] || "○", item.title, esc(item.detail))));
    });
  }

  /* ------------------------------------------------ tile / correlation ----- */

  function renderTileDetail(root, info, model, cursorMs, onSeek) {
    root.innerHTML = "";
    if (!info) { root.innerHTML = '<div class="empty">Click a tile on the map to inspect it.</div>'; return; }
    var w = info.world, c = info.chunk;

    root.appendChild(el(
      '<div class="stats">' +
      stat("Tile", info.tx + ", " + info.tz, "") +
      stat("Changes", info.inWindow + " <small>/ " + info.total + "</small>", "window / all") +
      '<div class="stat stat--wide"><div class="stat__k">World area (blocks)</div>' +
      '<div class="stat__v" style="font-size:13px;font-family:var(--mono)">X ' + w.x0 + "…" + (w.x1 - 1) +
      "  Z " + w.z0 + "…" + (w.z1 - 1) + "</div>" +
      '<div class="stat__k" style="margin-top:4px">Chunk ' + c.cx + ", " + c.cz +
      " &middot; tile is " + w.size + "×" + w.size + " blocks</div></div>" +
      "</div>"
    ));

    if (info.image) {
      var fig = el('<div style="padding:10px 12px"></div>');
      var img = document.createElement("img");
      img.src = info.image.url;
      img.alt = "Tile " + info.tx + ", " + info.tz;
      img.style.cssText = "width:100%;max-width:200px;image-rendering:pixelated;border:1px solid var(--border);border-radius:4px;display:block";
      fig.appendChild(img);
      fig.appendChild(el('<p class="hint">' + (info.image.historical
        ? "Saved snapshot from this run (<code>" + esc(info.image.name) + "</code>) &mdash; the tile as it looked then."
        : "Live tile fetched from the server &mdash; shows the world <b>now</b>, not at the cursor. Run the tracker with <code>SAVE_IMAGES=true</code> to get historical tiles.") + "</p>"));
      root.appendChild(fig);
    }

    /* Notes about THIS tile rather than the whole file: a file-wide report says
       nothing about the square you just clicked, which is usually the question. */
    if (info.events.length) {
      var loads = 0, edits = 0, offline = 0, uncovered = 0;
      info.events.forEach(function (e) {
        if (e.kind === "load") loads++; else edits++;
        if (e.online === 0) offline++;
        if (!e.inCoverage) uncovered++;
      });
      var notes = [];
      if (edits === 0) {
        notes.push(q("info", "○", "Isolated map activity",
          "All " + loads + " updates sit alone on a chunk boundary. This pattern does not establish movement or rule out a block edit."));
      } else if (loads === 0) {
        notes.push(q("info", "○", "Clustered map activity",
          "All " + edits + " updates touched neighbouring tiles. Building, terrain generation, lighting and ambient changes can produce this pattern."));
      } else {
        notes.push(q("info", "○", edits + " likely edit" + (edits > 1 ? "s" : "") + ", " + loads + " likely chunk load" + (loads > 1 ? "s" : ""),
          "Mixed: people pass through here and at least some of the changes look like real building."));
      }
      if (offline) {
        notes.push(q("warning", "⚠", offline + " change" + (offline > 1 ? "s" : "") + " here happened with nobody online",
          "So those cannot be attributed to a player at all &mdash; the world ticks without them."));
      }
      if (uncovered) {
        notes.push(q("warning", "⚠", uncovered + " change" + (uncovered > 1 ? "s" : "") + " sits outside every tracker run",
          "The overhang a run's first poll normally has &mdash; the feed's buffer plus the render queue &mdash; is already allowed for, so these are further out than the mechanism explains. Read their timing loosely."));
      }
      /* Height, when the isometric maps were also logged. A flat tile alone
         cannot say how high up a change was -- it is a top-down projection. */
      if (info.height) {
        notes.push(q("good", "✓", "Height about y " + Math.round(info.height.yMin) + " to " + Math.round(info.height.yMax),
          "Recovered by pairing this flat tile with " + info.height.sources +
          " isometric tile change(s) at the same moment: the isometric projection folds height into its vertical axis, so it supplies the Y that an overhead tile cannot." ));
      } else if (info.heightUnavailable) {
        notes.push(q("info", "○", "Height unknown",
          "Only one map type is logged, so there is no second projection to cross with. Set <code>MAP_TYPE=</code> (empty) in the tracker's .env to record the isometric maps too."));
      }
      notes.forEach(function (h) { root.appendChild(el(h)); });
      var changedCells = new Map();
      info.events.forEach(function (e) {
        if (e.tileMs > cursorMs) return;
        (e.blockCells || []).forEach(function (c) { changedCells.set(c.x + ", " + c.z, c); });
      });
      if (changedCells.size) {
        root.appendChild(el('<div class="group__body"><div class="stat__k">Changed surface blocks (X, Z)</div><p>' +
          esc(Array.from(changedCells.keys()).slice(0, 64).join(" · ")) +
          '</p><small>Visible image differences between fetched snapshots. Height, block type and player are unconfirmed.</small></div>'));
      }
    }

    if (info.events.length) {
      var list = el('<div class="feed"></div>');
      info.events.slice().reverse().slice(0, 60).forEach(function (t) {
        var item = document.createElement("div");
        item.className = "feed__item";
        item.innerHTML = '<span class="feed__t ts">' + M.fmtDate(t.tileMs) + "</span>" +
          '<span class="feed__who" style="font-weight:400">' +
            (t.online === null ? "?" : t.online + " online") +
            (t.roster.length ? " · " + esc(t.roster.join(", ")) : "") + "</span>" +
          '<span class="feed__tag">lag ' + M.fmtDur(t.lagMs) + "</span>";
        item.title = "rendered " + M.fmtStamp(t.tileMs) + " (corrected)\nobserved " + M.fmtStamp(t.capMs);
        item.addEventListener("click", function () { if (onSeek) onSeek(t.tileMs); });
        list.appendChild(item);
      });
      root.appendChild(el('<div class="group__body" style="padding-bottom:2px"><div class="stat__k">Change history</div></div>'));
      root.appendChild(list);
    }
  }

  /* The correlation read-out: for the moment at the cursor, what changed on the
     map and who could plausibly have caused it. This is the payoff of the skew
     correction -- without it the two sides are minutes apart and any attribution
     here would be noise. */
  function renderCorrelation(root, model, cursorMs, windowMs) {
    root.innerHTML = "";
    if (!model) { root.innerHTML = '<div class="empty">No data loaded.</div>'; return; }
    var span = windowMs || 60000;
    var from = cursorMs - span, to = cursorMs;
    /* Binary-searched slice, not a full filter. This runs on every throttled
       cursor tick, and scanning every tile to return the handful inside a 60s
       window was ~64k predicate calls a second on a day of data -- and it grows
       with the file forever while the answer stays a few elements. */
    var r = model.correlationRange;
    var source = r && from >= r.from && to <= r.to ? model.correlationTiles : model.tiles;
    var tiles = M.sliceRange(source, from, to, "tileMs");
    var snap = DV.snapshotAt(model, cursorMs);

    root.appendChild(el('<div class="stats">' +
      stat("Context", model.globalTileCount === undefined ? "Loaded data" : "Full dataset", "window does not rebuild assignments") +
      stat("Showing", M.fmtDur(span), "ending at cursor") +
      stat("Tile changes", String(tiles.length), tiles.length ? uniqueCells(tiles) + " distinct tiles" : "") +
      "</div>"));

    if (!tiles.length) {
      root.appendChild(el('<div class="empty">No tile changes in this window.</div>'));
    } else {
      // Attribution is only honest when exactly one player was online; anything
      // else is stated as ambiguous rather than guessed.
      var byCount = { 0: 0, 1: 0, many: 0, unknown: 0 };
      var perPlayer = new Map();
      tiles.forEach(function (t) {
        if (t.online === null) byCount.unknown++;
        else if (t.online === 0) byCount[0]++;
        else if (t.online === 1) {
          byCount[1]++;
          var who = t.roster.length === 1 ? t.roster[0] : "(unnamed, 1 online)";
          perPlayer.set(who, (perPlayer.get(who) || 0) + 1);
        } else byCount.many++;
      });

      var t = document.createElement("table");
      t.className = "tbl";
      t.innerHTML = "<thead><tr><th>Players online at render time</th><th class=num>Tiles</th></tr></thead>";
      var tb = document.createElement("tbody");
      function row(label, n, note) {
        if (!n) return;
        tb.appendChild(el("<tr><td>" + label + (note ? ' <span style="opacity:.6">' + note + "</span>" : "") +
          "</td><td class=num>" + n + "</td></tr>"));
      }
      row("One listed account &mdash; candidate", byCount[1], "render delay can cross logins/logouts");
      row("2 or more &mdash; ambiguous", byCount.many, "");
      row("No listed accounts", byCount[0], "may include queued player renders or ambient changes");
      row("Unknown", byCount.unknown, "no player sample yet");
      t.appendChild(tb);
      root.appendChild(t);

      if (perPlayer.size) {
        var pl = Array.from(perPlayer.entries()).sort(function (a, b) { return b[1] - a[1]; });
        var t2 = document.createElement("table");
        t2.className = "tbl";
        t2.style.marginTop = "8px";
        t2.innerHTML = "<thead><tr><th>Single listed account</th><th class=num>Tiles</th></tr></thead>";
        var tb2 = document.createElement("tbody");
        pl.forEach(function (p) {
          tb2.appendChild(el("<tr><td>" + esc(p[0]) + "</td><td class=num>" + p[1] + "</td></tr>"));
        });
        t2.appendChild(tb2);
        root.appendChild(t2);
      }
    }

    /* Everything that can make this correlation wrong, at this cursor. */
    var warn = [];
    /* About the correlation WINDOW, since that is what the table above counts.
       Judged at the cursor alone this said "both sides are missing" over a table
       of tile changes from the recorded part of the same window. */
    var offSpan = model.uncoveredMs(from, to);
    if (offSpan >= to - from) {
      warn.push(q("serious", "▲", "Tracker was off here", "Both sides of the correlation are missing for this whole window."));
    } else if (offSpan > 0) {
      warn.push(q("serious", "▲", "Tracker was off for " + M.fmtDur(offSpan) + " of this window",
        "What is listed comes from the recorded part. Changes in the gap were never seen, so the counts here are a floor, not a total."));
    }
    if (model.skew.ms > 0) {
      warn.push(q("info", "○", "Tile times shifted by −" + M.fmtDur(model.skew.ms),
        "Dynmap's clock runs ahead of the tracker host, so raw tile timestamps cannot be compared to player timestamps directly. This panel uses the corrected times."));
    }
    model.chunkWindows.forEach(function (wd) {
      if (wd.endMs < from || wd.startMs > to) return;
      warn.push(q(wd.lossy ? "critical" : "warning", wd.lossy ? "✖" : "⚠",
        "Dynmap poll outage in this window (" + M.fmtDur(wd.spanMs) + ")",
        wd.lossy ? "Longer than the " + M.fmtDur(model.retentionMs) + " retention buffer, so tile changes here are permanently lost."
                 : "Short enough that the next poll recovered it from the feed buffer."));
    });
    model.playerWindows.forEach(function (wd) {
      if (wd.endMs < from || wd.startMs > to) return;
      warn.push(q("warning", "⚠", "Player ping failed in this window",
        "The roster used for attribution is carried over from before the failure and may be stale."));
    });
    if (snap && snap.truncated) {
      warn.push(q("serious", "⚠", "Roster incomplete at this moment",
        "The server capped its name sample, so a sole-player attribution above may name the wrong person."));
    }
    warn.forEach(function (h) { root.appendChild(el(h)); });
  }

  function uniqueCells(tiles) {
    var s = new Set();
    tiles.forEach(function (t) { s.add(t.tx + "," + t.tz); });
    return s.size;
  }

  /* Hottest tiles as a ranked table: the same information the heatmap encodes in
     colour, available to anyone who cannot use the colour channel. */
  function renderTopTiles(root, rows, model, onPick) {
    root.innerHTML = "";
    if (!rows || !rows.length) { root.innerHTML = '<div class="empty">No tile changes in this window.</div>'; return; }
    var t = document.createElement("table");
    t.className = "tbl";
    t.innerHTML = "<thead><tr><th>Tile</th><th>Blocks X / Z</th><th class=num>Changes</th><th class=num>Last</th></tr></thead>";
    var tb = document.createElement("tbody");
    rows.forEach(function (r) {
      var tr = document.createElement("tr");
      tr.style.cursor = "pointer";
      tr.innerHTML =
        "<td><span class=swatch style=\"background:var(--heat-" + Math.max(0, r.bin) + ")\"></span>" +
          r.tx + ", " + r.tz + "</td>" +
        "<td>" + r.world.x0 + " / " + r.world.z0 + "</td>" +
        "<td class=num>" + r.n + "</td>" +
        "<td class='num ts'>" + M.fmtTime(r.lastMs) + "</td>";
      tr.addEventListener("click", function () { if (onPick) onPick(r); });
      tb.appendChild(tr);
    });
    t.appendChild(tb);
    root.appendChild(t);
  }

  /* ------------------------------------------------------------- lifecycle - */

  function renderEvents(root, model, onSeek) {
    root.innerHTML = "";
    if (!model) return;
    var items = [];
    model.events.forEach(function (e) { items.push({ ms: e.ms, kind: e.kind, text: e.raw }); });
    model.chunkWindows.forEach(function (w) {
      items.push({ ms: w.startMs, kind: w.lossy ? "loss" : "outage",
        text: "Dynmap poll " + (w.count > 1 ? w.count + " errors" : "error") + " (" + w.reasons.join(", ") + ") for " +
              M.fmtDur(w.spanMs) + (w.lossy ? " — tiles lost" : " — recovered") });
    });
    model.playerWindows.forEach(function (w) {
      items.push({ ms: w.startMs, kind: "outage",
        text: "Player ping " + (w.count > 1 ? w.count + " errors" : "error") + " (" + w.reasons.join(", ") + ")" });
    });
    items.sort(function (a, b) { return b.ms - a.ms; });
    if (!items.length) { root.innerHTML = '<div class="empty">No lifecycle events or errors.</div>'; return; }

    var ico = { start: "▶", stop: "■", unclean: "⚠", outage: "⚠", loss: "✖", other: "○" };
    items.forEach(function (it) {
      var item = document.createElement("div");
      item.className = "feed__item";
      item.innerHTML = '<span class="feed__t ts">' + M.fmtDate(it.ms) + "</span>" +
        '<span class="feed__who" style="font-weight:400">' + esc(it.text) + "</span>" +
        '<span class="feed__tag">' + ico[it.kind] + "</span>";
      item.addEventListener("click", function () { if (onSeek) onSeek(it.ms); });
      root.appendChild(item);
    });
  }

  /* ------------------------------------------------------------- tracks --- */

  /* Inferred paths, with the honesty up front: the score line says how often the
     number of live tracks matched the number of people actually online, which is
     the only external check available. */
  function renderTracks(root, tracks, score, model, onPick, overrides) {
    root.innerHTML = "";
    if (!tracks) { root.innerHTML = '<div class="empty">Enable "Inferred player tracks" to build these.</div>'; return; }
    if (!tracks.length) { root.innerHTML = '<div class="empty">No tracks in this window.</div>'; return; }

    var named = tracks.filter(function (t) { return t.player; }).length;
    root.appendChild(el('<div class="stats">' +
      stat("Player tracks", String(tracks.length), named + " attributable") +
      stat("Match roster", score ? Math.round(score.exact * 100) + "%" : "&mdash;",
           score ? "off by " + score.meanAbsErr.toFixed(2) + " on average" : "") +
      "</div>"));

    /* How much of what is on screen is the reviewer's own answer. The roster
       match above is a score for the MODEL, and it is measured on tracks the
       reviewer may have named themselves -- so say how many, or the number
       quietly starts grading agreement with oneself. */
    var byHand = tracks.filter(function (t) { return t.pinnedBy || t.biasId; }).length;
    var orphans = (overrides || []).filter(function (o) { return o.orphan; });
    if (byHand) {
      root.appendChild(el(q("info", "✎", byHand + " of these carry your own answer",
        "Set and likely marks are yours, not the signal's. They are drawn dashed on the map and " +
        "flagged in the list, and the roster match above counts them like any other track &mdash; " +
        "so it is a score for the model on " + (tracks.length - byHand) + " of these " + tracks.length + ".")));
    }
    var crossings = (overrides || []).filter(function (o) {
      return (o.kind === "link" || o.kind === "unlink") && !o.orphan;
    });
    if (crossings.length) {
      var denied = crossings.filter(function (o) { return o.kind === "unlink"; }).length;
      root.appendChild(el(q("info", "✎", crossings.length + " crossing" + (crossings.length > 1 ? "s" : "") + " you have ruled on",
        (crossings.length - denied) + " confirmed or re-attached, " + denied + " ruled out. " +
        "A crossing you re-attached also drops the pairing it displaced &mdash; one player leaves once and arrives once, " +
        "so the model's version of that jump is not drawn alongside yours.")));
    }
    if (orphans.length) {
      root.appendChild(el(q("warning", "⚠", orphans.length + " of your answers no longer match a track",
        "They were anchored to a moment and a place, and the linker no longer draws a path through it &mdash; " +
        "new data can re-cluster a neighbourhood, and changing the skew or render delay moves every point. " +
        "They are kept, not deleted: " +
        orphans.slice(0, 3).map(function (o) {
          return esc((o.player || (o.kind === "move" ? "moved point"
                                 : o.kind === "unlink" ? "ruled-out crossing" : "crossing")) +
                     " at " + M.fmtDate(o.ms)) +
                 (o.sameTrack ? " (both ends are now one path)" : "");
        }).join(", ") + (orphans.length > 3 ? ", and more" : "") + ".")));
    }

    /* A machine left running looks exactly like somebody standing still, so
       both are drawn as a person here. There used to be a pass that guessed
       between them; it guessed wrong often enough to delete real visits, and
       a track that is wrong on the page beats one that is not on it. */
    root.appendChild(el(q("info", "▣", "A chunk loader reads as a player standing still",
      "Renders only say a chunk was loaded, never who or what loaded it, so a farm somebody left " +
      "running produces the same fixed patch of activity as a person who stopped moving. Both appear " +
      "here as a track. Somewhere that keeps producing renders across days, especially with nobody " +
      "on the roster, is worth reading as machinery rather than as a person.")));

    if (score) {
      root.appendChild(el(q("info", "○", "Idle players are invisible here",
        "A track is built from chunks loading, which only happens when someone MOVES. " +
        "Standing still produces nothing, which is why the count runs under the roster " +
        Math.round(score.underCount * 100) + "% of the time rather than over it.")));
    }

    var t = document.createElement("table");
    t.className = "tbl";
    t.innerHTML = "<thead><tr><th>Start</th><th>For</th><th class=num>Blocks</th><th class=num>b/s</th><th>Who</th></tr></thead>";
    var tb = document.createElement("tbody");
    tracks.slice().sort(function (a, b) { return b.points.length - a.points.length; }).slice(0, 40).forEach(function (tr) {
      var row = document.createElement("tr");
      row.style.cursor = "pointer";
      row.innerHTML = "<td class=ts>" + M.fmtTime(tr.startMs) + "</td>" +
        "<td>" + M.fmtDur(tr.durationMs) + "</td>" +
        "<td class=num>" + tr.blocksTravelled.toLocaleString() + "</td>" +
        "<td class=num>" + tr.speedBlocksPerSec.toFixed(1) + "</td>" +
        "<td>" + (tr.player ? esc(tr.player) +
                    // Marked in the list too, not only in the detail panel: a
                    // column of names where some were typed by hand and some
                    // were inferred is not a list of the same kind of thing.
                    (tr.pinnedBy ? ' <span class="manual-badge" title="Saved manual assignment">Manual</span>'
                     : tr.biasId ? ' <span title="you marked this likely" style="opacity:.6">~</span>'
                     : !tr.confident ? ' <span style="opacity:.7">(likely)</span>' : "")
                 : '<span style="opacity:.65">' + (tr.candidates.length ? esc(tr.candidates.slice(0, 2).join(" / ")) : "unknown") + "</span>") + "</td>";
      row.title = tr.attribution || "Not pinned to anyone: more than one player fits, and nothing rules the others out.";
      row.addEventListener("click", function () { if (onPick) onPick(tr); });
      tb.appendChild(row);
    });
    t.appendChild(tb);
    root.appendChild(t);
  }

  /* --------------------------------------------------------- a crossing ----
     One jump, from both ends. The complaint this answers is that a crossing was
     the one thing on the map you could see and not interrogate: the two ends
     are routinely thousands of blocks apart, only the arrival was marked, and
     the panel that explained it could only be reached from a track you had
     already found. So: where it left and where it arrived, each with its time,
     its position, its nearest public portal and a button that takes you there;
     what the model made of it; and the two ways to disagree. */
  function renderEventDetail(root, ev, model, ui) {
    root.innerHTML = "";
    if (!ev) {
      root.innerHTML = '<div class="empty">Click a dashed hop on the map to inspect a crossing.</div>';
      return;
    }
    ui = ui || {};
    var mech = ev.byHand ? ev.kind : ev.kind;
    root.appendChild(el(
      '<div class="stats">' +
      '<div class="stat stat--wide"><div class="stat__k">Crossing' +
        (ev.player ? " &middot; " + esc(ev.player) : "") +
        (ev.byHand ? ' <span title="you said this" style="opacity:.6">✎</span>' : "") +
      '</div><div class="stat__v" style="font-size:15px">' + esc(mech) + "</div>" +
        (ev.explains ? '<div class="stat__k" style="margin-top:3px">' + esc(ev.explains) + "</div>" : "") +
        (ev.byHand && ev.wasKind && ev.wasKind !== ev.kind
          ? '<div class="stat__k" style="margin-top:3px;opacity:.7">the signal called it ' + esc(ev.wasKind) +
            (ev.wasExplains ? " &mdash; " + esc(ev.wasExplains) : "") + "</div>" : "") +
      "</div>" +
      stat("Apart", ev.blocks.toLocaleString() + " blocks", M.fmtDur(ev.gapSec * 1000) + " gap") +
      stat("Implied pace", ev.bps.toFixed(1) + " b/s",
           isFinite(ev.netherBps) ? ev.netherBps.toFixed(1) + " b/s if through the nether" : "") +
      "</div>"));

    /* The two ends as a table, because they are the same four facts twice and
       the reader is comparing them. */
    var t = document.createElement("table");
    t.className = "tbl";
    t.innerHTML = "<thead><tr><th></th><th>When</th><th>Where</th><th>Nearest portal</th><th></th></tr></thead>";
    var tb = document.createElement("tbody");
    [["Left", "from", ev.ms, ev.fromTx, ev.fromTz, ev.portalFrom, ev.fromMoved],
     ["Arrived", "to", ev.endMs, ev.toTx, ev.toTz, ev.portalTo, ev.toMoved]].forEach(function (row) {
      var tr = document.createElement("tr");
      tr.innerHTML = "<td>" + row[0] + "</td>" +
        '<td class="ts">' + M.fmtTime(row[2]) + "</td>" +
        "<td>" + Math.round(row[3]) + ", " + Math.round(row[4]) +
          (row[6] ? ' <span title="you moved this end ' + row[6] + ' blocks" style="opacity:.6">✎</span>' : "") + "</td>" +
        "<td>" + (row[5] ? esc(row[5].name) + ' <span style="opacity:.6">' +
                  Math.round(row[5].distBlocks) + "b</span>" : '<span style="opacity:.5">&mdash;</span>') + "</td>" +
        "<td></td>";
      var cell = tr.lastChild;
      var go = el('<button class="btn btn--sm" title="Put the cursor and the map on this end">Go</button>');
      go.addEventListener("click", function () { if (ui.onGo) ui.onGo(row[2], row[3], row[4]); });
      cell.appendChild(go);
      /* WHERE THE END REALLY IS. The position is a centroid of whatever was
         loading, and at a portal mouth that is routinely a hundred blocks off
         -- which is exactly the error that decides whether a public portal gets
         named. Correcting it here rather than hunting the point down in the
         track panel is the difference between the check being possible and
         being theoretical. */
      if (ui.onMoveEnd) {
        var mv = el('<button class="btn btn--sm" title="Click the map to say where this end really was">Move</button>');
        mv.addEventListener("click", function () { ui.onMoveEnd(ev, row[1]); });
        cell.appendChild(mv);
      }
      /* WHAT IT IS CONNECTED TO. The pairing takes the next path that could be
         the same player, and the next one is not always the right one -- the
         real continuation can be further down the list, or the model may have
         joined two people passing. Re-attaching an end says which path it
         really was, and the pairing it displaces is dropped rather than drawn
         alongside. */
      if (ui.onReattach) {
        var re = el('<button class="btn btn--sm" title="Click another path on the map to attach this end to it">Re-attach</button>');
        re.addEventListener("click", function () { ui.onReattach(ev, row[1]); });
        cell.appendChild(re);
      }
      tb.appendChild(tr);
    });
    t.appendChild(tb);
    root.appendChild(t);

    var nav = el('<div class="ovr__row" style="margin-top:8px"></div>');
    if (ui.onFit) {
      var fit = el('<button class="btn btn--sm" title="Zoom out until both ends are on screen">Show both ends</button>');
      fit.addEventListener("click", function () { ui.onFit(ev); });
      nav.appendChild(fit);
    }
    if (ui.onOpenTrack) {
      var a = el('<button class="btn btn--sm">Path before</button>');
      a.addEventListener("click", function () { ui.onOpenTrack(ev.fromTrack); });
      var b = el('<button class="btn btn--sm">Path after</button>');
      b.addEventListener("click", function () { ui.onOpenTrack(ev.toTrack); });
      nav.appendChild(a); nav.appendChild(b);
    }
    root.appendChild(nav);

    if (ui.onLink || ui.onUnlink) root.appendChild(crossingBlock(ev, ui));

    root.appendChild(el('<p class="hint">Both ends are position ESTIMATES, each good to about ' +
      (ev.posErrorBlocks || "?") + ' blocks, so a portal is only named when the player really was at it ' +
      '(within 16 blocks, with an estimate tight enough for 16 blocks to mean something). ' +
      'The 8:1 reading is arithmetic, not evidence: it says the distance would work out through the nether, ' +
      'never that they went that way.</p>'));
  }

  /* Correcting a crossing. Two claims again, and the same split as a track:
     "this is what it was" and "this never happened". */
  function crossingBlock(ev, ui) {
    var box = el('<div class="ovr"></div>');
    box.appendChild(el('<div class="stat__k" style="padding:0 0 4px">' +
      (ev.byHand ? "You said: " + esc(ev.kind) : "How did they get there?") + "</div>"));

    var sel = document.createElement("select");
    sel.className = "ovr__who";
    [["unknown", "a crossing, means unknown"], ["portal", "portal pair"], ["nether", "through the nether"],
     ["pearl", "ender pearl"], ["elytra", "elytra"], ["boat", "ice boat"], ["command", "command / teleport"]]
      .forEach(function (m) {
        var o = document.createElement("option");
        o.value = m[0]; o.textContent = m[1];
        sel.appendChild(o);
      });
    sel.value = ev.byHand ? ev.kind : (ev.kind === "dimension" ? "nether" : ev.kind === "portal" ? "portal" : "unknown");
    box.appendChild(sel);

    var row = el('<div class="ovr__row"></div>');
    var note = el('<div class="ovr__status"></div>');
    function status(msg, bad) {
      note.textContent = msg || "";
      note.style.color = bad ? "var(--status-serious)" : "var(--text-3)";
    }
    if (ui.onLink) {
      var save = el('<button class="btn btn--sm" title="Record what this crossing actually was. Keeps the model\'s own reading next to it.">Confirm</button>');
      save.addEventListener("click", function () {
        save.disabled = true;
        ui.onLink(ev, sel.value, function (err) { save.disabled = false; status(err || "saved", !!err); });
      });
      row.appendChild(save);
    }
    if (ui.onUnlink) {
      var no = el('<button class="btn btn--sm" title="These two paths are not one journey. The crossing stops being drawn.">Not a crossing</button>');
      no.addEventListener("click", function () {
        no.disabled = true;
        ui.onUnlink(ev, function (err) { no.disabled = false; status(err || "saved", !!err); });
      });
      row.appendChild(no);
    }
    if (ev.overrideId && ui.onClear) {
      var c = el('<button class="btn btn--sm">Clear</button>');
      c.addEventListener("click", function () {
        c.disabled = true;
        ui.onClear(ev.overrideId, function (err) { c.disabled = false; status(err || "cleared", !!err); });
      });
      row.appendChild(c);
    }
    box.appendChild(row);
    box.appendChild(note);
    if (ui.backend === "local") status("saved in this browser only — no server store", false);
    return box;
  }

  /* One track in full: who, when, how it moved, and every event that starts or
     ends on it. This is the answer to "what actually happened here". */
  /* ---------------------------------------------- the reviewer's answer ----
     Two controls, because there are two different claims. "Set" is an
     assertion: it goes through the same assign() the model's own certainties go
     through, so it propagates by elimination to every overlapping track.
     "Likely" is a preference that only decides between names the evidence still
     allows, and says so when the evidence refuses it.

     THE MODEL'S OWN READING STAYS ON SCREEN. Once a track is pinned, its
     player/attribution fields carry the reviewer's answer -- so the candidate
     list, the conflict and the refusal are printed underneath rather than
     replaced. A viewer whose whole point is separating evidence from guesswork
     cannot have one silently overwrite the other. */
  function overrideBlock(tr, model, ui) {
    var box = el('<div class="ovr"></div>');
    var pinned = ui.pin || null, biased = ui.bias || null;

    var head = pinned ? "Manual assignment: " + esc(pinned.player)
             : biased ? "You marked this likely " + esc(biased.player)
             : "Whose is it?";
    box.appendChild(el('<div class="stat__k" style="padding:0 0 4px">' + head + "</div>"));

    var sel = document.createElement("select");
    sel.className = "ovr__who";
    sel.appendChild(el('<option value="">choose a player&hellip;</option>'));
    var seen = {};
    function group(label, names) {
      var fresh = names.filter(function (n) { return n && !seen[n] && (seen[n] = 1); });
      if (!fresh.length) return;
      var g = document.createElement("optgroup");
      g.label = label;
      fresh.forEach(function (n) {
        var o = document.createElement("option");
        o.value = n; o.textContent = n;
        g.appendChild(o);
      });
      sel.appendChild(g);
    }
    /* Candidates first, everybody else after -- but everybody else IS offered.
       This server hides players from Dynmap (dyncount reads 0 with three people
       on), so "not in the roster" is not the same as "not there", and a reviewer
       who knows who was on must be able to say so. The refusal machinery will
       still tell them the evidence disagrees. */
    group("Online for all of it", tr.viable || []);
    group("Seen during it", tr.candidates || []);
    group("Everyone in the log", allNames(model));
    var current = (pinned && pinned.player) || (biased && biased.player) || tr.player || "";
    if (current) sel.value = current;
    box.appendChild(sel);
    var reason = document.createElement("input");
    reason.type = "text"; reason.maxLength = 200; reason.placeholder = "Reason or historical context (optional)";
    reason.setAttribute("aria-label", "Manual assignment note");
    reason.value = (pinned && pinned.note) || (biased && biased.note) || "";
    box.appendChild(reason);
    if (pinned) box.appendChild(el('<p class="hint">Saved for this track at ' + esc(M.fmtStamp(pinned.ms)) +
      (pinned.created ? ' · recorded ' + esc(pinned.created) : '') + '. Separate from calibration.</p>'));

    var row = el('<div class="ovr__row"></div>');
    function button(label, title, fn) {
      var b = el('<button class="btn btn--sm" title="' + esc(title) + '">' + esc(label) + "</button>");
      b.addEventListener("click", function () {
        var name = sel.value;
        if (!name) { status("pick a player first", true); return; }
        b.disabled = true;
        fn(name, function (err) { b.disabled = false; status(err || "saved", !!err); },reason.value);
      });
      return b;
    }
    if (ui.onSet) row.appendChild(button("Assign manually", "Save this track's player with a time and position anchor. This is a manual correction, separate from calibration.", ui.onSet));
    if (ui.onLikely) row.appendChild(button("Likely", "A hunch. Only used where the evidence has run out, and refused if the roster or the geometry disagrees.", ui.onLikely));
    if ((pinned || biased) && ui.onClear) {
      var c = el('<button class="btn btn--sm" title="Remove your answer and let the model speak for itself">Clear</button>');
      c.addEventListener("click", function () {
        c.disabled = true;
        ui.onClear((pinned || biased).id, function (err) { c.disabled = false; status(err || "cleared", !!err); });
      });
      row.appendChild(c);
    }
    if (ui.onMove && ui.movePoint) {
      var mv = el('<button class="btn btn--sm" title="Click the map to say where they really were at ' +
                  esc(M.fmtTime(ui.movePoint.ms)) + '">Move ' + esc(M.fmtTime(ui.movePoint.ms)) + "</button>");
      mv.addEventListener("click", function () { ui.onMove(ui.movePoint); status("click the map", false); });
      row.appendChild(mv);
    }
    box.appendChild(row);

    var note = document.createElement("div");
    note.className = "ovr__status";
    box.appendChild(note);
    function status(msg, bad) {
      note.textContent = msg || "";
      note.style.color = bad ? "var(--status-serious)" : "var(--text-3)";
    }
    if (ui.error) status(ui.error, true);
    else if (ui.backend === "local") status("saved in this browser only — no server store", false);

    // What the evidence says, kept visible next to what you said about it.
    var says = [];
    if (tr.conflict) says.push('<span style="color:var(--status-serious)">▲ ' + esc(tr.conflict) + "</span>");
    if (tr.biasRefused) says.push('<span style="color:var(--status-serious)">▲ not applied: ' + esc(tr.biasRefused) + "</span>");
    if (pinned || biased) {
      says.push("The signal alone left " +
        (tr.viable && tr.viable.length ? esc(tr.viable.join(", ")) : "nobody") + " viable" +
        (tr.candidates && tr.candidates.length > (tr.viable || []).length
          ? " of " + esc(tr.candidates.join(", ")) : "") + ".");
    }
    if (ui.moves && ui.moves.length) {
      says.push(ui.moves.length + " position" + (ui.moves.length > 1 ? "s" : "") + " moved by hand" +
        (ui.moves[0].movedBlocks ? " (" + ui.moves.map(function (m2) { return m2.movedBlocks + "b"; }).join(", ") + ")" : "") + ".");
    }
    if (says.length) box.appendChild(el('<p class="hint" style="margin:4px 0 0">' + says.join("<br>") + "</p>"));
    return box;
  }

  /* Every name the log ever carried, cached on the model -- the dropdown is
     rebuilt on every track click and this is a full pass over the snapshots. */
  function allNames(model) {
    if (!model) return [];
    if (model._allNames) return model._allNames;
    var seen = {}, out = [];
    (model.snapshots || []).forEach(function (s) {
      for (var i = 0; i < s.roster.length; i++) {
        if (!seen[s.roster[i]]) { seen[s.roster[i]] = 1; out.push(s.roster[i]); }
      }
    });
    out.sort();
    model._allNames = out;
    return out;
  }

  function renderTrackDetail(root, tr, events, model, hue, onSeek, ui) {
    root.innerHTML = "";
    if (!tr) {
      root.innerHTML = '<div class="empty">Click a track on the map to inspect it.</div>';
      return;
    }
    ui = ui || {};
    var mine = (events || []).filter(function (e) {
      return e.fromTrack === tr.id || e.toTrack === tr.id;
    });
    var who = tr.player
      ? esc(tr.player) + (tr.pinnedBy ? " <span class='manual-badge'>Manual</span>" : tr.confident ? "" : " <span style='opacity:.7'>(likely)</span>")
      : "<span style='opacity:.7'>unattributed</span>";

    root.appendChild(el(
      '<div class="stats">' +
      '<div class="stat stat--wide"><div class="stat__k">Track #' + tr.id +
        /* hue is a resolved colour now, not a CSS custom-property name: player
           colours are generated around the hue circle and have no token. */
        (hue ? ' <span class="swatch" style="background:' + esc(hue) + '"></span>' : '') +
        '</div><div class="stat__v" style="font-size:15px">' + who + '</div>' +
        (tr.attribution ? '<div class="stat__k" style="margin-top:3px">' + esc(tr.attribution) + '</div>' : '') +
      '</div>' +
      stat("From", M.fmtTime(tr.startMs), "") +
      stat("To", M.fmtTime(tr.lastMs), M.fmtDur(tr.durationMs)) +
      stat("Travelled", tr.blocksTravelled + " blocks", tr.speedBlocksPerSec.toFixed(1) + " b/s avg") +
      stat("Chunks seen", String(tr.chunks || 0), "position +/- " + (tr.loadRadiusBlocks || 0) + " blocks") +
      "</div>"));

    if (ui.onSet || ui.onLikely) root.appendChild(overrideBlock(tr, model, ui));

    // time spent per movement mode
    var modes = Object.keys(tr.modeTime || {}).sort(function (a, b) { return tr.modeTime[b] - tr.modeTime[a]; });
    if (modes.length) {
      var t = document.createElement("table");
      t.className = "tbl";
      t.innerHTML = "<thead><tr><th>How it moved</th><th class=num>Time</th></tr></thead>";
      var tb = document.createElement("tbody");
      modes.forEach(function (mo) {
        tb.appendChild(el("<tr><td>" + esc(mo) + "</td><td class=num>" +
          M.fmtDur(tr.modeTime[mo] * 1000) + "</td></tr>"));
      });
      t.appendChild(tb);
      root.appendChild(t);
    }

    root.appendChild(el('<div class="group__body" style="padding:8px 0 2px"><div class="stat__k">Events on this track (' +
      mine.length + ')</div></div>'));
    if (!mine.length) {
      root.appendChild(el('<div class="empty">No teleports or dimension changes.</div>'));
    } else {
      var feed = el('<div class="feed"></div>');
      mine.forEach(function (e) {
        /* Where the OTHER end is, not just that there is one. This row used to
           say "left here" and stop, which is half of a crossing -- the half you
           are already looking at. */
        var away = e.fromTrack === tr.id
          ? "left for " + Math.round(e.toTx) + ", " + Math.round(e.toTz)
          : "arrived from " + Math.round(e.fromTx) + ", " + Math.round(e.fromTz);
        var item = document.createElement("div");
        item.className = "feed__item";
        item.innerHTML = '<span class="feed__t ts">' + M.fmtTime(e.ms) + "</span>" +
          '<span class="feed__who" style="font-weight:400">' + esc(away) + " &middot; " + e.blocks + "b" +
            (e.explains ? '<br><span style="opacity:.75;font-size:11px">' + esc(e.explains) + "</span>" : "") +
          "</span>" +
          '<span class="feed__tag">' + esc(e.kind) + (e.byHand ? " ✎" : "") + "</span>";
        item.title = "Open this crossing";
        item.style.cursor = "pointer";
        item.addEventListener("click", function () {
          if (ui.onOpenEvent) ui.onOpenEvent(e);
          else if (onSeek) onSeek(e.ms);
        });
        feed.appendChild(item);
      });
      root.appendChild(feed);
    }

    root.appendChild(el('<p class="hint">The line is where the player probably was &mdash; the centre of the ' +
      'chunks loading around them &mdash; not the path they walked. Chunks load in a disc ahead of and ' +
      'around a player, so the tiles lighting up are usually not the ones being walked over.</p>'));
  }

  /* --------------------------------------------------- who is where ------- */

  /* The occupancy read-out: who was likely in the picked area at the cursor,
     as a ranked list of probabilities, and every online name's belief. These
     are not shares of one thing: each name's number is that name's own
     probability of being there, so a group of five lists all five near 1 and
     a name the signal cannot place lists low everywhere. */
  function renderOccupancy(root, v, ui) {
    if (!v) { root.innerHTML = '<div class="empty">Turn on &ldquo;Player probabilities&rdquo; to see who was likely where.</div>'; return; }
    function pct(p) { return p === null || p === undefined ? "&mdash;" : Math.round(100 * p) + "%"; }
    function bar(p, col) {
      return '<div style="height:8px;background:var(--surface-3,var(--border));border-radius:2px;min-width:60px">' +
        '<div style="height:8px;width:' + Math.round(100 * Math.max(0, Math.min(1, p))) + '%;background:' + col + ';border-radius:2px"></div></div>';
    }
    function sw(name) { return '<span class="swatch" style="background:' + ui.colour(name) + '"></span>'; }
    var parts = [];
    /* RENDER DELAY. Renders arrive a queue delay after what caused them, and
       for a moving player every second of error is 4-6 blocks. The model
       estimates it per two minutes of render time; it is shown here, and can
       be pinned when the reviewer knows better (a full render, a restart). */
    if (v.delay) {
      var ser = v.delay.series || [], dmin = Infinity, dmax = 0, spark = "";
      ser.forEach(function (d) { dmin = Math.min(dmin, d[1]); dmax = Math.max(dmax, d[1]); });
      if (ser.length > 1) {
        var Wd = 120, Hd = 16, top = Math.max(dmax, 60000), t0d = ser[0][0], t1d = ser[ser.length - 1][0];
        spark = '<svg width="' + Wd + '" height="' + Hd + '" style="vertical-align:middle" role="img" aria-label="estimated delay over the window"><polyline fill="none" stroke="var(--text-2)" stroke-width="1.5" points="' +
          ser.map(function (d) { return ((d[0] - t0d) / Math.max(1, t1d - t0d) * (Wd - 2) + 1).toFixed(1) + "," + (Hd - 1 - d[1] / top * (Hd - 2)).toFixed(1); }).join(" ") + '"/></svg>';
      }
      var opts = [0, 15, 30, 45, 60, 90, 120, 180, 300].map(function (s) {
        return '<option value="' + s + '"' + (s === (ui.delaySec || 0) ? " selected" : "") + ">" + (s ? s + " s" : "Auto") + "</option>";
      }).join("");
      parts.push('<div class="row row--wrap" style="padding:8px 12px 0;font-size:11.5px;color:var(--text-2)">Render delay ' +
        '<select data-delay>' + opts + "</select> " +
        (v.delay.auto ? "estimated " + (v.delay.nowMs !== null ? Math.round(v.delay.nowMs / 1000) + " s now" : "&mdash;") +
          (ser.length > 1 ? ", " + Math.round(dmin / 1000) + "&ndash;" + Math.round(dmax / 1000) + " s in view " + spark : "")
          : "pinned at " + Math.round(v.delay.fixedMs / 1000) + " s") + "</div>");
    }
    if (v.area) {
      parts.push('<div class="row row--wrap" style="padding:8px 12px 0"><span style="font-size:11.5px;color:var(--text-2)">Within</span>' +
        [32, 64, 128, 256].map(function (r) {
          return '<button class="btn" data-r="' + r + '"' + (r === v.area.r ? ' aria-pressed="true" style="font-weight:600"' : "") + ">" + r + "</button>";
        }).join("") +
        '<span style="font-size:11.5px;color:var(--text-2)">blocks of ' + Math.round(v.area.x) + ", " + Math.round(v.area.z) + " at " + M.fmtTime(v.cursor) + "</span></div>");
      if (!v.area.ranked.length) parts.push('<div class="empty">Nobody online at the cursor.</div>');
      else {
        parts.push('<table class="tbl"><thead><tr><th>Player</th><th>Here</th><th class="num">P</th><th class="num">Elsewhere</th></tr></thead><tbody>' +
          v.area.ranked.map(function (r) {
            return "<tr><td>" + sw(r.name) + esc(r.name) + "</td><td>" + bar(r.p, ui.colour(r.name)) + '</td><td class="num">' + pct(r.p) +
              '</td><td class="num">' + pct(r.hidden) + "</td></tr>";
          }).join("") + "</tbody></table>");
      }
    } else {
      parts.push('<p class="hint" style="margin:8px 12px">Click the map to rank who was likely in that area at the cursor.</p>');
    }
    var hist = new Map((v.history || []).map(function (h) { return [h.name, h]; }));
    if (!v.now.length) parts.push('<div class="empty">Nobody online at the cursor.</div>');
    else {
      // Short headers and the strip on its own row: the side panel is narrow.
      parts.push('<table class="tbl" style="margin-top:8px;width:100%;table-layout:auto"><thead><tr><th>Online</th><th>Best point</th>' +
        '<th class="num" title="probability within 32 blocks of the best point">32</th><th class="num" title="within 64 blocks">64</th>' +
        '<th class="num" title="in another dimension">Away</th></tr></thead><tbody>' +
        v.now.map(function (n) {
          var h = hist.get(n.name), strip = "";
          if (h && h.strip.length) {
            /* One bar per step of the window: height is how concentrated the
               belief was (mass in the best 3x3 chunks), the grey cap how much of
               it was in another dimension. Variable certainty over time, which a
               line through the best points cannot show. */
            var W = 220, Hh = 18, t0 = h.strip[0][0], t1 = h.strip[h.strip.length - 1][0], span = Math.max(1, t1 - t0), bw = Math.max(1, W / h.strip.length);
            strip = '<svg viewBox="0 0 ' + W + " " + Hh + '" preserveAspectRatio="none" width="100%" height="' + Hh + '" style="display:block" role="img" aria-label="certainty over the window">' +
              h.strip.map(function (s) {
                var x = (s[0] - t0) / span * (W - bw), hv = Math.round(s[1] * (Hh - 2)), hh = Math.round(s[2] * (Hh - 2));
                return '<rect x="' + x.toFixed(1) + '" y="' + (Hh - hv) + '" width="' + bw.toFixed(1) + '" height="' + hv + '" fill="' + ui.colour(n.name) + '"/>' +
                  (hh ? '<rect x="' + x.toFixed(1) + '" y="0" width="' + bw.toFixed(1) + '" height="' + hh + '" fill="var(--text-3)" opacity="0.5"/>' : "");
              }).join("") +
              (v.cursor >= t0 && v.cursor <= t1 ? '<line x1="' + ((v.cursor - t0) / span * W).toFixed(1) + '" x2="' + ((v.cursor - t0) / span * W).toFixed(1) + '" y1="0" y2="' + Hh + '" stroke="var(--text-1)" stroke-width="1"/>' : "") +
              "</svg>";
          }
          var at = 'data-x="' + Math.round(n.x) + '" data-z="' + Math.round(n.z) + '" style="cursor:pointer"';
          return "<tr " + at + '><td style="word-break:break-all">' + sw(n.name) + esc(n.name) + '</td><td style="white-space:nowrap">' +
            Math.round(n.x) + ", " + Math.round(n.z) + '</td><td class="num">' + pct(n.near32) + '</td><td class="num">' + pct(n.near64) +
            '</td><td class="num">' + pct(n.hidden) + "</td></tr>" +
            (strip ? "<tr " + at + '><td colspan="5" style="padding-top:0;border-top:0">' + strip + "</td></tr>" : "");
        }).join("") + "</tbody></table>");
    }
    parts.push('<p class="hint" style="margin:8px 12px">Each name&rsquo;s own probability, so a group lists everyone in it. ' +
      'Bright map patches are sure, faint washes are not; the paler trail is the window averaged. ' +
      '&ldquo;Elsewhere&rdquo; is another dimension (the map only shows the overworld). ' +
      'Strip: certainty per step, grey = elsewhere.</p>');
    root.innerHTML = parts.join("");
    var dsel = root.querySelector("select[data-delay]");
    if (dsel && ui.onDelay) dsel.addEventListener("change", function () { ui.onDelay(Number(dsel.value)); });
    Array.prototype.forEach.call(root.querySelectorAll("button[data-r]"), function (b) {
      b.addEventListener("click", function () { ui.onRadius(Number(b.getAttribute("data-r"))); });
    });
    Array.prototype.forEach.call(root.querySelectorAll("tr[data-x]"), function (tr) {
      tr.addEventListener("click", function () { ui.onFocus(Number(tr.getAttribute("data-x")), Number(tr.getAttribute("data-z"))); });
    });
  }

  DV.panels = {
    renderOccupancy: renderOccupancy,
    renderTrackDetail: renderTrackDetail,
    renderEventDetail: renderEventDetail,
    renderTracks: renderTracks,
    renderNow: renderNow,
    renderTransitions: renderTransitions,
    renderSnapshotTable: renderSnapshotTable,
    renderQuality: renderQuality,
    renderTileDetail: renderTileDetail,
    renderCorrelation: renderCorrelation,
    renderTopTiles: renderTopTiles,
    renderEvents: renderEvents,
    esc: esc, el: el
  };
})(window.DV);
