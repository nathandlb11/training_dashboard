/* Cohérence de la charge de qualité (pastilles verte / orange) — partagé par le dashboard et le calendrier. */
(function () {
  'use strict';
  // ------------------------------------------------------------
  // Cohérence de la charge de qualité planifiée (pastilles au-dessus des barres)
  //   Qualité pondérée = sub-seuil × 1 + VO2 × 2 (minutes ; zone grise non comptée), rapportée au temps total brut.
  //   Règle 1 : 15 % ≤ qualité ≤ 25 %.
  //   Règle 2 : qualité ≤ moyenne de la qualité des 4 semaines précédentes + 5 points.
  // Zones attendues dans l'ordre EF / zone grise / sub-seuil / VO2.
  // ------------------------------------------------------------
  const QUALITY_WEIGHTS = [0, 0, 1, 2];
  const QUALITY_MIN_PCT = 15;
  const QUALITY_MAX_PCT = 25;
  const QUALITY_MAX_JUMP_PTS = 5;
  const QUALITY_LOOKBACK_WEEKS = 4;
  const COHERENCE_OK_COLOR = '#22c55e';
  const COHERENCE_WARN_COLOR = '#f59e0b';

  function shiftIsoWeek(iso, weeks) {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + weeks * 7);
    return d.toISOString().slice(0, 10);
  }

  /** Minutes de qualité pondérées (sub-seuil ×1, VO2 ×2 ; zone grise non comptée) d'un tableau [EF, grise, sub-seuil, VO2]. */
  function weightedQuality(minutes) {
    return (minutes || []).reduce((t, v, i) => t + (v || 0) * (QUALITY_WEIGHTS[i] || 0), 0);
  }

  const QUALITY_LINE_LABEL = 'Qualité pondérée (min)';
  const QUALITY_LINE_COLOR = '#a78bfa';

  /** Courbe des minutes de qualité pondérées, sur un axe secondaire `yQuality` ; pointillés à partir de `firstPlannedIdx`. */
  function qualityLineDataset(points, firstPlannedIdx, hidden) {
    return {
      type: 'line',
      label: QUALITY_LINE_LABEL,
      isQualityLine: true,
      data: points,
      yAxisID: 'yQuality',
      borderColor: QUALITY_LINE_COLOR,
      backgroundColor: QUALITY_LINE_COLOR,
      borderWidth: 2,
      pointRadius: 3,
      tension: 0.25,
      order: -1,
      hidden: !!hidden,
      segment: {
        borderDash: (ctx) => (firstPlannedIdx != null && ctx.p1DataIndex >= firstPlannedIdx ? [6, 4] : undefined),
      },
    };
  }

  /** Axe secondaire (droite) des minutes pondérées, affiché seulement quand la courbe est visible. */
  function qualityAxis(color, gridColor) {
    return {
      position: 'right',
      beginAtZero: true,
      title: { display: true, text: 'Min. qualité pondérées', color },
      ticks: { color },
      grid: { drawOnChartArea: false, color: gridColor },
      display: 'auto',
    };
  }

  /** Renvoie Map(semaine -> détail) pour les semaines de `targetWeeks`, à partir des minutes par zone (réel + prévu). */
  function computeQualityCoherence(allWeeks, minutesByWeek, targetWeeks) {
    const stats = new Map();
    for (const w of allWeeks) {
      const m = minutesByWeek(w);
      const total = m.reduce((t, v) => t + v, 0);
      const quality = m.reduce((t, v, i) => t + v * (QUALITY_WEIGHTS[i] || 0), 0);
      stats.set(w, { total, quality, minutes: m, pct: total > 0 ? (quality / total) * 100 : null });
    }
    const result = new Map();
    for (const w of targetWeeks) {
      const cur = stats.get(w);
      if (!cur || !cur.total) continue;
      const history = [];
      for (let k = 1; k <= QUALITY_LOOKBACK_WEEKS; k++) {
        const pw = shiftIsoWeek(w, -k);
        const st = stats.get(pw);
        if (st && st.pct != null) history.push({ week: pw, pct: st.pct });
      }
      const avg = history.length ? history.reduce((t, h) => t + h.pct, 0) / history.length : null;
      const inRange = cur.pct >= QUALITY_MIN_PCT && cur.pct <= QUALITY_MAX_PCT;
      const jumpOk = avg == null || cur.pct <= avg + QUALITY_MAX_JUMP_PTS;
      result.set(w, { ...cur, history, avg, inRange, jumpOk, ok: inRange && jumpOk });
    }
    return result;
  }

  /** Infobulle : % de qualité pondéré + moyenne des 4 semaines précédentes (pastille seulement si `withDot`). */
  function coherenceFooterLines(c, withDot) {
    if (!c) return [];
    const p = (v) => `${Math.round(v)} %`;
    const dot = withDot ? (c.ok ? '🟢 ' : '🟠 ') : '';
    // La raison d'une pastille orange est indiquée entre parenthèses, à côté du chiffre en cause.
    const rangeFlag = withDot && !c.inRange ? (c.pct < QUALITY_MIN_PCT ? ` (< ${QUALITY_MIN_PCT} %)` : ` (> ${QUALITY_MAX_PCT} %)`) : '';
    const jumpFlag = withDot && !c.jumpOk ? ` (+${Math.round(c.pct - c.avg)} pt > ${QUALITY_MAX_JUMP_PTS})` : '';
    return ['', `${dot}Qualité ${p(c.pct)}${rangeFlag} · moy. ${QUALITY_LOOKBACK_WEEKS} sem. ${c.avg == null ? '—' : p(c.avg)}${jumpFlag}`];
  }

  /** Dessine une pastille au-dessus de la pile visible de chaque semaine évaluée. */
  const coherenceDotsPlugin = {
    id: 'coherenceDots',
    afterDatasetsDraw(chart, args, pluginOpts) {
      const map = pluginOpts && pluginOpts.byWeek;
      if (!map || !map.size) return;
      const { ctx } = chart;
      const labels = chart.data.datasets[0] ? chart.data.datasets[0].data.map((d) => d.x) : [];
      labels.forEach((week, idx) => {
        const c = map.get(week);
        if (!c) return;
        let top = Infinity;
        let x = null;
        chart.data.datasets.forEach((ds, di) => {
          if (!chart.isDatasetVisible(di) || ds.isQualityLine) return;
          const el = chart.getDatasetMeta(di).data[idx];
          if (!el || !(ds.data[idx] && ds.data[idx].y > 0)) return;
          top = Math.min(top, el.y);
          x = el.x;
        });
        if (x == null) return;
        ctx.save();
        ctx.beginPath();
        ctx.arc(x, top - 9, 5, 0, Math.PI * 2);
        ctx.fillStyle = c.ok ? COHERENCE_OK_COLOR : COHERENCE_WARN_COLOR;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = window.ChartTheme ? window.ChartTheme.pick('#18181b', '#ffffff') : '#18181b';
        ctx.stroke();
        ctx.restore();
      });
    },
  };

  window.QualityCoherence = {
    QUALITY_MIN_PCT,
    QUALITY_MAX_PCT,
    QUALITY_MAX_JUMP_PTS,
    QUALITY_LOOKBACK_WEEKS,
    shiftIsoWeek,
    computeQualityCoherence,
    coherenceFooterLines,
    coherenceDotsPlugin,
    weightedQuality,
    qualityLineDataset,
    qualityAxis,
    QUALITY_LINE_LABEL,
  };
})();
