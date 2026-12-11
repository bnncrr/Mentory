// Loaded inside the same opaque OpenMAIC iframe used for saved boards and snapshots.
(() => {
  const byId = id => document.getElementById(id);
  const format = n => String(Number(n.toPrecision(5)));
  function plot(evaluate, {xmin,xmax,ymin,ymax}) {
    const left = 62, top = 10, width = 556, height = 226;
    const sx = x => left + width * (x - xmin) / (xmax - xmin);
    const sy = y => top + height * (ymax - y) / (ymax - ymin);
    const grid = byId('grid');
    function svg(name, attrs, text) {
      const el = document.createElementNS('http://www.w3.org/2000/svg', name);
      for (const [key,value] of Object.entries(attrs)) el.setAttribute(key, value);
      if (text !== undefined) el.textContent = text;
      grid.append(el);
    }
    for (let i=0; i<=4; i++) {
      const x = xmin + (xmax-xmin)*i/4, y = ymin + (ymax-ymin)*i/4;
      svg('path',{d:`M${sx(x)} ${top}v${height}M${left} ${sy(y)}h${width}`,fill:'none',stroke:'#d8deeb'});
      svg('text',{x:sx(x),y:257,'text-anchor':'middle',fill:'#52617a','font-size':14},format(x));
      svg('text',{x:left-8,y:sy(y)+5,'text-anchor':'end',fill:'#52617a','font-size':14},format(y));
    }
    if (xmin <= 0 && xmax >= 0) svg('path',{d:`M${sx(0)} ${top}v${height}`,stroke:'#788698','stroke-width':1.5});
    if (ymin <= 0 && ymax >= 0) svg('path',{d:`M${left} ${sy(0)}h${width}`,stroke:'#788698','stroke-width':1.5});
    const xInput = byId('x'), aInput = byId('a');
    function update() {
      const a = Number(aInput?.value || 0), x = Number(xInput.value), y = evaluate(x,a);
      const path = [];
      let previous;
      for (let i=0; i<=500; i++) {
        const xx = xmin + (xmax-xmin)*i/500, yy = evaluate(xx,a);
        if (!Number.isFinite(yy) || yy < ymin-(ymax-ymin) || yy > ymax+(ymax-ymin)) { previous = undefined; continue; }
        const mid = previous && evaluate((previous.x+xx)/2,a);
        const continuous = previous && Number.isFinite(mid) && Math.abs(mid-(previous.y+yy)/2) < (ymax-ymin)/8;
        path.push(`${continuous?'L':'M'}${sx(xx).toFixed(2)},${sy(yy).toFixed(2)}`);
        previous = {x:xx,y:yy};
      }
      byId('curve').setAttribute('d',path.join(' '));
      if (aInput) byId('a-read').textContent = '= '+format(a);
      byId('x-read').textContent = '= '+format(x);
      const finite = Number.isFinite(y);
      byId('point').style.display = finite ? '' : 'none';
      if (finite) { byId('point').setAttribute('cx', sx(x)); byId('point').setAttribute('cy', sy(y)); }
      byId('result').textContent = finite ? `x = ${format(x)} 时，y ≈ ${format(y)}${y<ymin||y>ymax?'（超出纵轴范围）':''}` : '当前取样点没有有限实数值。';
      window.Mentory?.setState({...(aInput ? {a} : {}), x, y:finite?y:null});
    }
    xInput.oninput = update; if (aInput) aInput.oninput = update; update();
  }
  function relations(nodes, links) {
    const select = byId('concept'), list = document.querySelector('.relations');
    function update() {
      const node = nodes.find(n => n.label === select.value) || nodes[0];
      select.value = node.label;
      document.querySelector('.focus h3').textContent = node.label;
      document.querySelector('.focus p').textContent = node.detail || '';
      list.replaceChildren();
      for (const edge of links.filter(l => l.from === node.label || l.to === node.label)) {
        const related = edge.from === node.label ? edge.to : edge.from;
        const button = document.createElement('button'), start = document.createElement('b'), arrow = document.createElement('span'), end = document.createElement('b');
        start.textContent = edge.from; arrow.textContent = `─ ${edge.label} →`; end.textContent = edge.to;
        button.append(start,arrow,end); button.setAttribute('aria-label',`${edge.from}，${edge.label}，${edge.to}。查看${related}`);
        button.onclick = () => { select.value = related; select.dispatchEvent(new Event('input',{bubbles:true})); select.focus(); };
        list.append(button);
      }
      if (!list.children.length) list.textContent = '当前概念没有相连的关系。';
      window.Mentory?.setState({concept:node.label});
    }
    select.oninput = update; select.onchange = update; update();
  }
  const tangent = angle => Math.abs(Math.cos(angle)) < 1e-14 ? NaN : Math.tan(angle);
  window.MentoryVisuals = window.MindAlongVisuals = {plot,relations,tangent};
})();
