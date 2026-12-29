import { kitchenColumns } from "../src/kitchen";

export const resourceUri = "ui://house/kitchen.html";

export const kitchenApp = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kitchen comparison</title><style>
:root{color-scheme:light dark;font:14px/1.45 system-ui}body{margin:12px}
h1{font:600 20px/1.2 Georgia,serif}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{text-align:right;border-bottom:1px solid #87978b66;padding:.5rem .3rem}
th:first-child{text-align:left}td{font-weight:550}small,p{opacity:.8}
</style></head>
<body><h1>Kitchen comparison</h1>
<table aria-live="polite"><thead></thead><tbody></tbody></table>
<p id="status">Waiting for measurements…</p>
<details><summary>How to read these measurements</summary>
<p>Prep is the longest clear run. Total excludes blind corners. Cold to sink is measured between appliance fronts. Side and roof are indicative opening areas, not measured daylight.</p></details>
<script>
const columns=${JSON.stringify(kitchenColumns)};
const cell=(row,tag,value)=>{const el=document.createElement(tag);el.textContent=value;row.append(el)};
const display = result => {
  const rows=result?.structuredContent?.revisions;
  const status=document.getElementById("status");
  const head=document.querySelector("thead"), body=document.querySelector("tbody");
  head.replaceChildren();body.replaceChildren();
  if(!Array.isArray(rows)||!rows.length||rows.length>2||!rows.every(r=>Number.isSafeInteger(r?.number)&&r.number>0)){
    status.textContent="Measurements unavailable.";return;
  }
  const header=head.insertRow();
  cell(header,"th","Measure");
  for(const entry of rows)cell(header,"th","Revision "+entry.number);
  for(const [key,label,unit] of columns){
    const row=body.insertRow();cell(row,"th",label+" ("+unit+")");
    for(const entry of rows){
      const value=entry.kitchen?.[key];
      cell(row,"td",Number.isFinite(value)?value.toFixed(2):"–");
    }
  }
  status.textContent=rows.some(r=>!r.kitchen)?"A revision has no identified kitchen.":"Indicative measurements from the published layout.";
};
const protocolVersion="2026-01-26";
let phase="pending";
const send=message=>parent.postMessage({jsonrpc:"2.0",...message},"*");
addEventListener("message",event=>{
  const msg=event.data;
  if(event.source!==parent||msg?.jsonrpc!=="2.0")return;
  if(msg.method==="ui/resource-teardown"){
    phase="closed";display(null);send({id:msg.id,result:{}});
  }else if(phase==="pending"&&msg.id===1&&msg.method===undefined){
    if("error" in msg||msg.result?.protocolVersion!==protocolVersion){
      phase="closed";display(null);return;
    }
    phase="ready";send({method:"ui/notifications/initialized",params:{}});
  }else if(phase==="ready"&&msg.method==="ui/notifications/tool-result")display(msg.params);
});
send({id:1,method:"ui/initialize",params:{protocolVersion,appInfo:{name:"house-kitchen",version:"1.0.0"},appCapabilities:{}}});
</script></body></html>`;
