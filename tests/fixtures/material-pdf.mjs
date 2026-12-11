// Small deterministic PDFs. A null page contains only a raster.
export function materialPdf(pages) {
  const stream=body=>'<< /Length '+Buffer.byteLength(body)+' >>\nstream\n'+body+'\nendstream';
  const text=value=>value.replace(/[()\\]/g,'\\$&');
  const pageIds=pages.map((_,index)=>5+index*2);
  const objects=['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count '+pages.length+' /Kids ['+pageIds.map(id=>id+' 0 R').join(' ')+'] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< >>'];
  for (const [index,page] of pages.entries()) {
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 580 200] /Resources << /Font << /F1 3 0 R >> >> /Contents '+(pageIds[index]+1)+' 0 R >>');
    const body=page===null?'q 100 0 0 100 10 10 cm BI /W 1 /H 1 /CS /RGB /BPC 8 /F /AHx ID 3060BB> EI Q'
      :'BT /F1 12 Tf 18 168 Td ('+text(page)+') Tj ET';
    objects.push(stream(body));
  }
  let pdf='%PDF-1.4\n';
  const offsets=[];
  for (const [index,object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf+=(index+1)+' 0 obj\n'+object+'\nendobj\n';
  }
  const start=Buffer.byteLength(pdf), size=offsets.length+1;
  return Buffer.from(pdf+'xref\n0 '+size+'\n0000000000 65535 f \n'+
    offsets.map(offset=>String(offset).padStart(10,'0')+' 00000 n \n').join('')+
    'trailer\n<< /Size '+size+' /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n');
}
