/* Manual, time-bounded group observations. These preserve ambiguity: naming
   two people in an area never pins either person to an individual track. */
(function (DV) {
  "use strict";
  function names(value) {
    var list = Array.isArray(value) ? value : String(value || "").split(/[\s,;]+/);
    var seen = new Set();
    return list.map(function (s) { return String(s).trim(); }).filter(function (s) {
      var key = s.toLowerCase(); if (!s || seen.has(key)) return false;
      seen.add(key); return true;
    });
  }
  function validate(r) {
    if (!isFinite(r.ms) || !isFinite(r.bMs) || r.bMs <= r.ms) return "End must be after start.";
    if (![r.ax,r.az,r.bx,r.bz].every(function (v) { return typeof v === "number" && isFinite(v) && Math.abs(v) <= 30e6; }) || r.ax >= r.bx || r.az >= r.bz)
      return "Draw an area with width and height.";
    var ns = names(r.players);
    if (ns.length < 2 || ns.length > 16 || ns.some(function (n) { return !/^[A-Za-z0-9_]{1,32}$/.test(n); }))
      return "Enter 2–16 different player names, separated by commas.";
    return "";
  }
  function visible(r, from, to, cursor) {
    return r.kind === "region" && r.ms <= Math.min(to,cursor) && r.bMs >= from;
  }
  function localTime(ms) {
    var d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
    return isFinite(ms) ? d.toISOString().slice(0,19) : "";
  }
  function create(root, ui) {
    var records = [], draft = null, editing = null, busy = false;
    function el(tag, text) { var e = document.createElement(tag); if (text) e.textContent = text; return e; }
    function button(text, fn) { var b = el("button",text); b.type="button"; b.className="btn"; b.addEventListener("click",fn); return b; }
    var hint=el("p","Draw an area for two or more likely players. This saves a group observation; it does not choose which track belongs to whom."); hint.className="hint"; root.appendChild(hint);
    var toolbar=el("div"), draw=button("Draw region", function () {
      if (busy) return;
      ui.map.setRegionMode(!ui.map.regionMode());
      draw.classList.toggle("is-armed",ui.map.regionMode());
      status.textContent=ui.map.regionMode()?"Drag an area on the map. Escape cancels.":"Drawing cancelled.";
      if (ui.map.regionMode()) ui.showMap();
    }); draw.id="regionDraw"; toolbar.appendChild(draw);
    toolbar.appendChild(button("Cancel",reset)); root.appendChild(toolbar);
    var form=el("form"); form.className="region-form"; root.appendChild(form);
    function input(label,id,type) { var l=el("label",label), i=el("input"); i.id=id;i.type=type || "text";i.required=true;l.htmlFor=id;form.appendChild(l);form.appendChild(i);return i; }
    var players=input("Likely players (comma separated)","regionPlayers"); players.placeholder="Alpha, Bravo"; players.autocomplete="off";
    var start=input("From (local time)","regionFrom","datetime-local"), end=input("Until (local time)","regionTo","datetime-local"); start.step=end.step="1";
    form.appendChild(button("Use current window",setTimes));
    var bounds=el("p","No area selected.");bounds.id="regionBounds";bounds.className="hint";form.appendChild(bounds);
    var note=input("Note (optional)","regionNote");note.required=false;note.maxLength=200;
    var save=el("button","Save likely region");save.type="submit";save.className="btn btn--primary";save.id="regionSave";form.appendChild(save);
    var status=el("p");status.id="regionStatus";status.className="hint";status.setAttribute("role","status");root.appendChild(status);
    var list=el("div");list.id="regionList";root.appendChild(list);
    function setTimes() { var w=ui.window();start.value=localTime(w.t0);end.value=localTime(Math.min(w.t1,ui.cursor())); }
    function preview() { ui.map.setRegionDraft(draft); bounds.textContent=draft ? "X "+Math.round(draft.ax)+" … "+Math.round(draft.bx)+" · Z "+Math.round(draft.az)+" … "+Math.round(draft.bz) : "No area selected."; }
    function reset() { if (busy) return;editing=null;draft=null;players.value=note.value=start.value=end.value="";save.textContent="Save likely region";ui.map.setRegionMode(false);draw.classList.remove("is-armed");preview();status.textContent=""; }
    function refresh(next) {
      records=next.filter(function (r) { return r.kind === "region"; });ui.map.setRegions(records);list.replaceChildren();
      if (!records.length) { list.appendChild(el("p","No saved regions."));return; }
      records.forEach(function (r) {
        var row=el("div");row.className="region-record";
        row.appendChild(el("strong",r.players.join(" + ")+" · likely · manual"));
        row.appendChild(el("p",new Date(r.ms).toLocaleString()+" → "+new Date(r.bMs).toLocaleString()));
        if(r.note) row.appendChild(el("p",r.note));
        if(r.created) row.appendChild(el("small","Recorded "+new Date(r.created).toLocaleString()));
        row.appendChild(button("Show",function(){ui.show(r);ui.showMap();}));
        row.appendChild(button("Edit",function(){if(busy)return;editing=r.id;draft={ax:r.ax,az:r.az,bx:r.bx,bz:r.bz};players.value=r.players.join(", ");start.value=localTime(r.ms);end.value=localTime(r.bMs);note.value=r.note;save.textContent="Update likely region";preview();status.textContent="Editing saved region.";}));
        row.appendChild(button("Remove",function(){if(busy)return;busy=true;ui.remove(r.id).then(function(next){if(editing===r.id){busy=false;reset();busy=true;}refresh(next);status.textContent="Region removed.";}).catch(failed).finally(function(){busy=false;});}));
        list.appendChild(row);
      });
    }
    function failed(e){status.textContent=e.message || String(e);}
    form.addEventListener("submit",function(ev){
      ev.preventDefault();if(busy)return;
      var r=Object.assign({id:editing,kind:"region",scope:"region",ms:new Date(start.value).getTime(),bMs:new Date(end.value).getTime(),players:names(players.value),note:note.value},draft || {});
      var error=validate(r);if(error){status.textContent=error;return;}
      busy=true;save.disabled=true;
      ui.save(r).then(function(next){busy=false;reset();refresh(next);status.textContent="Likely region saved ("+DV.overrides.backend()+").";}).catch(failed).finally(function(){busy=false;save.disabled=false;});
    });
    document.addEventListener("keydown",function(ev){if(ev.key==="Escape"){ui.map.setRegionMode(false);draw.classList.remove("is-armed");}});
    return {refresh:refresh,cancelDraw:function(){draw.classList.remove("is-armed");status.textContent="Drawing cancelled.";},selected:function(r){draft=r;draw.classList.remove("is-armed");if(!start.value || !end.value)setTimes();preview();status.textContent="Area selected. Add names and save.";ui.showControls();}};
  }
  DV.regions={names:names,validate:validate,visible:visible,create:create};
})(window.DV);
