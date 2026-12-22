/**
 * ACWR sur une échelle (Dashboard : ACWR du jour ; Compétition : ACWR prévu le jour de la course).
 * Zone visée 1,0 à 1,3, comme dans le calendrier et le graphique de charge.
 */
(function () {
  'use strict';

  const ZONES = [
    { to: 0.8, label: 'Charge basse', hint: 'récupération ou affûtage', color: '#19b3ff' },
    { to: 1.0, label: 'Sous la zone', hint: 'charge en légère baisse', color: '#8b8d98' },
    { to: 1.3, label: 'Zone visée', hint: 'charge en progression', color: '#1fc46a' },
    { to: 1.5, label: 'Au-dessus', hint: 'la charge monte vite', color: '#f5a524' },
    { to: Infinity, label: 'Trop élevé', hint: 'pic de charge', color: '#ef4444' },
  ];
  const LO = 0.4;
  const HI = 1.7;

  const has = (v) => typeof v === 'number' && Number.isFinite(v);
  /** Zone de la valeur telle qu'affichée (deux décimales), bornes de la zone visée incluses. */
  function zone(v) {
    if (!has(v)) return null;
    const x = Math.round(v * 100) / 100;
    return ZONES.find((z) => x < z.to || (z.to === 1.3 && x === 1.3));
  }
  const fmt = (v) => (has(v) ? v.toFixed(2).replace('.', ',') : '–');
  const pos = (v) => `${(((Math.min(HI, Math.max(LO, v)) - LO) / (HI - LO)) * 100).toFixed(1)}%`;

  /** Barre des zones, avec un repère sur la valeur. */
  function bar(v) {
    const current = zone(v);
    let from = LO;
    const segments = ZONES.map((z) => {
      const to = Math.min(HI, z.to);
      const html = `<i style="flex:${(to - from).toFixed(2)};background:${z.color}"${z === current ? ' class="on"' : ''}></i>`;
      from = to;
      return html;
    }).join('');
    const ticks = [0.8, 1.0, 1.3, 1.5].map((t) => `<span style="left:${pos(t)}">${t.toFixed(1).replace('.', ',')}</span>`).join('');
    return `<div class="gauge" aria-hidden="true"><div class="gauge-bar">${segments}</div>${has(v) ? `<b style="left:${pos(v)}"></b>` : ''}<div class="gauge-ticks">${ticks}</div></div>`;
  }

  window.AcwrGauge = { zone, fmt, bar, has };
})();
