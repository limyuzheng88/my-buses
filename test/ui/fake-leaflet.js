// Stand-in for Leaflet with the parts the app uses. Like real Leaflet, a tap on a marker also reaches the map
// unless the marker was made with bubblingMouseEvents: false.
(() => {
  const evts = () => { const h = {}; return { on(e, f) { (h[e] = h[e] || []).push(f); return this; }, _fire(e, a) { (h[e] || []).forEach((f) => f(a)); } }; };
  window.__markers = []; window.__lines = []; window.__routeDots = []; window.__fits = []; window.__arrows = [];
  const forget = (it) => { for (const k of ['__labels', '__lines', '__routeDots', '__arrows']) { const a = window[k]; if (a && a.includes(it)) a.splice(a.indexOf(it), 1); } };
  window.L = {
    canvas(o) { if (!o.pane) window.__canvas = o; return { canvas: true, o }; },
    latLngBounds(pts) { return { pts }; },
    polyline(pts, o) { return { pts, o, addTo(g) { g.items.push(this); window.__lines.push(this); return this; } }; },
    map(id, opts) { const m = Object.assign(evts(), { c: [0, 0], z: 0, opts,
      fire(e, a) { this._fire(e, a); },
      getContainer() { return document.getElementById(id); }, getMinZoom() { return opts.minZoom || 0; }, getMaxZoom() { return opts.maxZoom || 19; },
      mouseEventToContainerPoint(e) { const r = this.getContainer().getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; },
      setZoomAround(p, z) { window.__zoomArounds = (window.__zoomArounds || 0) + 1; this.z = z; this.fire('moveend'); return this; },
      createPane(name) { const p = { name, style: {} }; (this.panes = this.panes || {})[name] = p; return p; },
      fitBounds(b, o) { window.__fits.push({ n: b.pts.length, o }); const la = b.pts.map((p) => p[0]), ln = b.pts.map((p) => p[1]); this.c = [(Math.min(...la) + Math.max(...la)) / 2, (Math.min(...ln) + Math.max(...ln)) / 2]; this.z = o && o.maxZoom ? Math.min(16, o.maxZoom) : 16; this.fire('moveend'); return this; },
      setView(c, z) { this.c = c; this.z = z; this.fire('moveend'); return this; }, getZoom() { return this.z; },
      getCenter() { return { lat: this.c[0], lng: this.c[1] }; },
      getBounds() { const d = 0.004 * Math.pow(2, 17 - this.z); const [la, ln] = this.c; return { getSouth: () => la - d, getNorth: () => la + d, getWest: () => ln - d, getEast: () => ln + d }; },
      project(ll, z) { const k = Math.pow(2, z) * 256 / 360; const pt = { x: ll[1] * k, y: -ll[0] * k, add([dx, dy]) { return { x: this.x + dx, y: this.y + dy, add: this.add }; } }; return pt; },
      unproject(pt, z) { const k = Math.pow(2, z) * 256 / 360; return [-pt.y / k, pt.x / k]; },
      invalidateSize() { window.__sizes = (window.__sizes || 0) + 1; }, panTo(c) { window.__pans = (window.__pans || []).concat([c.map((v) => +(+v).toFixed(5)) ]); this.c = c; this.fire('moveend'); return this; } }); window.__map = m; return m; },
    divIcon(o) { return { divIcon: true, o }; },
    marker(ll, o) { const mk = Object.assign(evts(), { ll, o, fire(e, a) { this._fire(e, a); if (e === 'click' && o.bubblingMouseEvents !== false) window.__map.fire('click', a); },
      addTo(g) { g.items.push(this); if (o.pane === 'route') window.__arrows.push(this); else (window.__labels = window.__labels || []).push(this); return this; } }); return mk; },
    tileLayer(url) { window.__tiles = url; return { addTo() { return this; } }; },
    layerGroup() { const items = []; return { items, addTo() { return this; }, clearLayers() { for (const it of items) forget(it); items.length = 0; if (this === window.__stopsLayer) window.__markers.length = 0; } }; },
    circleMarker(ll, o) { const mk = Object.assign(evts(), { ll, o,
      fire(e, a) { this._fire(e, a); if (e === 'click' && o.bubblingMouseEvents !== false) window.__map.fire('click', a); },
      addTo(g) { g.items.push(this); if (o.renderer && o.renderer.o && o.renderer.o.pane === 'route') { window.__routeDots.push(this); return this; } if (!window.__stopsLayer && (o.radius === 8 || o.radius === 11)) window.__stopsLayer = g; if (g === window.__stopsLayer) window.__markers.push(this); return this; } }); return mk; },
  };
})();
