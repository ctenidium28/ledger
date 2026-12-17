/* 記事グラフ。公開版は data/graph.json、編集中の内容はこのブラウザの localStorage に保存する。 */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const svg = $("graph-canvas"), inspector = $("graph-inspector"), status = $("graph-status");
  const STORE = "knowledge-ledger-graph-draft-v2";
  const NS = "http://www.w3.org/2000/svg";
  const DEFAULT_COLOR = "#58a6ff";
  let graph = {version: 2, nodes: [], edges: [], groups: [], deleted: []};
  let published = null;
  let selected = new Set();
  let action = null;
  let edgeStart = null;
  let drag = null;
  let view = {x: 0, y: 0, w: 1200, h: 760};
  const lookup = (type, id) => graph[type + "s"].find(item => item.id === id);
  const key = (type, id) => `${type}:${id}`;
  const number = (v, fallback) => Number.isFinite(Number(v)) ? Number(v) : fallback;
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const safeColor = (c, fallback = DEFAULT_COLOR) => /^#[0-9a-f]{6}$/i.test(c || "") ? c : fallback;
  const uid = () => `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  function normalize(raw) {
    if (raw?.version !== 2 || ![raw.nodes, raw.edges, raw.groups, raw.deleted].every(Array.isArray)) throw new Error("JSONの形式が正しくありません");
    const nodes = raw.nodes.map(n => ({
      ...(n.article ? {article: String(n.article), missing: !!n.missing} : {}),
      ...(n.customLabel ? {customLabel:true} : {}), ...(n.customGroup ? {customGroup:true} : {}),
      id: String(n.id), label: String(n.label ?? "ノード"), description: String(n.description ?? "").slice(0, 3000),
      x: number(n.x, 100), y: number(n.y, 100),
      size: clamp(number(n.size, 150), 80, 300), color: safeColor(n.color)
    }));
    const ids = new Set(nodes.map(n => n.id));
    if (ids.size !== nodes.length) throw new Error("ノードIDが重複しています");
    const edges = raw.edges.filter(e => ids.has(String(e.from)) && ids.has(String(e.to))).map(e => ({
      ...(e.auto ? {auto:true} : {}), ...(e.custom ? {custom:true} : {}),
      id: String(e.id), from: String(e.from), to: String(e.to),
      type: ["undirected", "directed", "bidirectional"].includes(e.type) ? e.type : "undirected",
      label: String(e.label ?? "").slice(0, 150),
      waypoints: Array.isArray(e.waypoints) ? e.waypoints.slice(0, 30).map(p => ({x: clamp(number(p.x,0),-100000,100000), y:clamp(number(p.y,0),-100000,100000)})) : []
    }));
    const groups = raw.groups.map(g => ({
      ...(g.path ? {path:String(g.path), parentId:g.parentId || null} : {}), ...(g.custom ? {custom:true} : {}),
      id: String(g.id), name: String(g.name ?? "グループ"), color: safeColor(g.color, "#8b5cf6"),
      nodeIds: Array.isArray(g.nodeIds) ? [...new Set(g.nodeIds.map(String).filter(id => ids.has(id)))] : []
    }));
    if (new Set(edges.map(e=>e.id)).size !== edges.length || new Set(groups.map(g=>g.id)).size !== groups.length) throw new Error("IDが重複しています");
    return {version:2, nodes, edges, groups, deleted:[...new Set(raw.deleted.map(String))]};
  }

  // 旧データの size (80–300) を文字サイズ (12–40px) に換算する。
  const fontSize = n => Math.round(12 + (n.size - 80) * 28 / 220);
  const textContext = document.createElement("canvas").getContext("2d");
  function nodeWidth(n) {
    const size = fontSize(n);
    if (!textContext) return Math.max(size, n.label.length * size) + 12;
    textContext.font = `600 ${size}px "Noto Sans CJK JP", "Yu Gothic", sans-serif`;
    return Math.max(size, textContext.measureText(n.label).width) + 12;
  }
  const nodeHeight = n => fontSize(n) * 1.25 + 8;
  function descendants(group) {
    return [group, ...graph.groups.filter(g => g.parentId === group.id).flatMap(descendants)];
  }
  function groupRect(group) {
    const nodes = group.nodeIds.map(id => lookup("node", id)).filter(Boolean);
    const parts = nodes.map(n => ({x:n.x-nodeWidth(n)/2, y:n.y-nodeHeight(n)/2,
      right:n.x+nodeWidth(n)/2, bottom:n.y+nodeHeight(n)/2}));
    for (const g of graph.groups) if (g.parentId === group.id) {
      const child = groupRect(g);
      if (child) parts.push(child);
    }
    if (!parts.length) return null;
    const x = Math.min(...parts.map(b=>b.x))-28;
    return {x, y:Math.min(...parts.map(b=>b.y))-44,
      right:Math.max(x+group.name.length*17+32,...parts.map(b=>b.right+28)),
      bottom:Math.max(...parts.map(b=>b.bottom))+28};
  }
  function articleUrl(node) {
    if (node?.missing || !node?.article) return null;
    const match = node.article.match(/^(ledger|notes|resources)\/([^/]+)$/);
    return match ? "./index.html#/article/" + match[1] + "/" + encodeURIComponent(match[2]) : null;
  }
  function svgElement(tag, props = {}, parent = svg) {
    const el = document.createElementNS(NS, tag);
    for (const [k,v] of Object.entries(props)) el.setAttribute(k, String(v));
    parent.append(el);return el;
  }
  function edgePoint(node, next) {
    const dx = next.x-node.x, dy = next.y-node.y;
    if (!dx && !dy) return {x:node.x,y:node.y};
    const t = Math.min((nodeWidth(node)/2)/(Math.abs(dx)||1e-9), (nodeHeight(node)/2)/(Math.abs(dy)||1e-9));
    return {x:node.x+dx*t,y:node.y+dy*t};
  }
  function route(edge) {
    const a=lookup("node",edge.from),b=lookup("node",edge.to);
    if (!a||!b)return [];
    if (a.id===b.id && edge.waypoints.length===0) return [
      {x:a.x+nodeWidth(a)/2,y:a.y},{x:a.x+nodeWidth(a)/2+60,y:a.y-110},
      {x:a.x-nodeWidth(a)/2-60,y:a.y-110},{x:a.x-nodeWidth(a)/2,y:a.y}
    ];
    let via=edge.waypoints;
    // 相互参照は向きの異なる独立した辺。中心線の左右に分離して選択できるようにする。
    if(!via.length && a !== b && edge.type==="directed" &&
       graph.edges.some(e=>e.from===b.id && e.to===a.id && e.type==="directed")) {
      const dx=b.x-a.x,dy=b.y-a.y,d=Math.hypot(dx,dy)||1;
      via=[{x:(a.x+b.x)/2-20*dy/d,y:(a.y+b.y)/2+20*dx/d}];
    }
    return [edgePoint(a,via[0]||b),...via,edgePoint(b,via[via.length-1]||a)];
  }
  function middle(points) {
    let lengths=[],total=0;
    for(let i=1;i<points.length;i++) {let d=Math.hypot(points[i].x-points[i-1].x,points[i].y-points[i-1].y);lengths.push(d);total+=d;}
    let n=total/2;
    for(let i=0;i<lengths.length;i++) if((n-=lengths[i])<=0){let t=(n+lengths[i])/(lengths[i]||1);return{x:points[i].x+(points[i+1].x-points[i].x)*t,y:points[i].y+(points[i+1].y-points[i].y)*t};}
    return points[0]||{x:0,y:0};
  }
  function draw() {
    svg.replaceChildren();
    svg.classList.toggle("reading", tools.hidden);
    svg.setAttribute("viewBox", `${view.x} ${view.y} ${view.w} ${view.h}`);
    const defs=svgElement("defs");
    for(const [id,reverse] of [["graph-arrow",false],["graph-arrow-reverse",true]]) {
      const marker=svgElement("marker",{id,viewBox:"0 0 10 10",refX:reverse?1:9,refY:5,markerWidth:7,markerHeight:7,orient:"auto-start-reverse"},defs);
      svgElement("path",{d:"M 0 0 L 10 5 L 0 10 Z",fill:"#9ab1c5"},marker);
    }
    svgElement("rect",{x:view.x,y:view.y,width:view.w,height:view.h,fill:"transparent","data-kind":"background"});
    for(const g of graph.groups){const r=groupRect(g);if(!r)continue;
      const grp=svgElement("g",{"data-kind":"group","data-id":g.id,class:`graph-group ${selected.has(key("group",g.id))?"selected":""}`});
      svgElement("rect",{x:r.x,y:r.y,width:r.right-r.x,height:r.bottom-r.y,rx:20,fill:g.color,"fill-opacity":0.13,stroke:g.color,"stroke-width":2,"stroke-dasharray":"9 5"},grp);
      const t=svgElement("text",{x:r.x+14,y:r.y+23,class:"graph-group-title"},grp);t.textContent=g.name;
    }
    for(const e of graph.edges){const points=route(e);if(!points.length)continue;
      const d=points.map((p,i)=>`${i?'L':'M'}${p.x},${p.y}`).join(" ");
      const grp=svgElement("g",{"data-kind":"edge","data-id":e.id,class:`graph-edge ${selected.has(key("edge",e.id))?"selected":""}`});
      const attrs={d,fill:"none",stroke:"#9ab1c5","stroke-width":selected.has(key("edge",e.id))?3:2};
      if(e.type==="directed"||e.type==="bidirectional")attrs["marker-end"]="url(#graph-arrow)";
      if(e.type==="bidirectional")attrs["marker-start"]="url(#graph-arrow-reverse)";
      svgElement("path",attrs,grp);
      svgElement("path",{d,fill:"none",stroke:"transparent","stroke-width":17,class:"graph-edge-hit"},grp);
      if(e.label){const m=middle(points);const t=svgElement("text",{x:m.x,y:m.y-8,"text-anchor":"middle",class:"graph-edge-label","pointer-events":"none"},grp);t.textContent=e.label;}
      if(selected.has(key("edge",e.id)))e.waypoints.forEach((p,i)=>svgElement("circle",{cx:p.x,cy:p.y,r:7,class:"graph-waypoint","data-kind":"waypoint","data-id":e.id,"data-index":i},svg));
    }
    for(const n of graph.nodes){const grp=svgElement("g",{"data-kind":"node","data-id":n.id,class:`graph-node ${selected.has(key("node",n.id))?"selected":""}`});
      if (tools.hidden && articleUrl(n)) {
        grp.classList.add("article-node");
        grp.setAttribute("role", "link");
        grp.setAttribute("tabindex", "0");
        grp.setAttribute("aria-label", n.label + "（新しいタブで開く）");
      }
      // 透明なヒット領域は操作用。画面には文字だけを描画する。
      svgElement("rect",{x:n.x-nodeWidth(n)/2,y:n.y-nodeHeight(n)/2,width:nodeWidth(n),height:nodeHeight(n),fill:"transparent",stroke:"none"},grp);
      const label=svgElement("text",{x:n.x,y:n.y,"text-anchor":"middle","dominant-baseline":"central",class:"graph-node-label",fill:n.color,"font-size":fontSize(n),"pointer-events":"none"},grp);
      label.textContent=n.label;
      if(n.missing)grp.classList.add("missing");
      if(n.description || n.missing){const tip=svgElement("title",{},grp);tip.textContent=n.missing?"参照元の記事がありません":n.description;}
    }
  }
  function statusText(s) {status.textContent=s;}
  function save() {
    if (!published) return;
    try{localStorage.setItem(STORE,JSON.stringify({published,graph}));}
    catch(e){statusText("保存不可：ブラウザのストレージを確認してください");}
  }
  function changed() {draw();save();}
  function inspect() {
    if(selected.size!==1){inspector.innerHTML=selected.size?`<p>${selected.size}個選択中</p>`:"";return;}
    const [type,id]=[...selected][0].split(":");const obj=lookup(type,id);
    if(!obj){inspector.textContent="";return;}
    if(type==="node")inspector.innerHTML=`<h3>ノード</h3>${obj.missing?"<p>参照元の記事がありません</p>":""}<label>ラベル<input data-field="label" maxlength="150" value="${escapeHtml(obj.label)}"></label><label>説明<textarea data-field="description" rows="5" maxlength="3000">${escapeHtml(obj.description)}</textarea></label><label>文字サイズ <output id="graph-node-size">${fontSize(obj)}px</output><input type="range" min="80" max="300" step="5" data-field="size" value="${obj.size}"></label><label>色<input type="color" data-field="color" value="${obj.color}"></label>`;
    else if(type==="edge")inspector.innerHTML=`<h3>エッジ</h3><label>ラベル<input data-field="label" maxlength="150" value="${escapeHtml(obj.label)}"></label><label>種類<select data-field="type"><option value="undirected">無向辺</option><option value="directed">有向辺</option><option value="bidirectional">双方向</option></select></label><button type="button" id="graph-add-waypoint">経由点を追加</button>`;
    else if(type==="group")inspector.innerHTML=`<h3>グループ</h3><label>名前<input data-field="name" maxlength="150" value="${escapeHtml(obj.name)}"></label><label>領域の色<input type="color" data-field="color" value="${obj.color}"></label><fieldset><legend>所属ノード</legend>${graph.nodes.map(n=>`<label class="graph-check"><input type="checkbox" data-node-id="${escapeHtml(n.id)}" ${obj.nodeIds.includes(n.id)?"checked":""}>${escapeHtml(n.label)}</label>`).join("")}</fieldset>`;
    if(type==="edge")inspector.querySelector("select").value=obj.type;
  }
  function select(kind,id,ctrl){const k=key(kind,id);if(ctrl){if(selected.has(k))selected.delete(k);else selected.add(k);}else if(!selected.has(k))selected=new Set([k]);draw();inspect();}
  function newNode(){const c=pointAt({clientX:svg.getBoundingClientRect().left+svg.clientWidth/2,clientY:svg.getBoundingClientRect().top+svg.clientHeight/2});const n={id:uid(),x:c.x+(graph.nodes.length%3-1)*100,y:c.y+(Math.floor(graph.nodes.length%9/3)-1)*70,label:"新しいノード",description:"",size:150,color:DEFAULT_COLOR};graph.nodes.push(n);selected=new Set([key("node",n.id)]);changed();inspect();}
  function newGroup(){const ids=[...selected].filter(x=>x.startsWith("node:")).map(x=>x.slice(5));if(!ids.length){statusText("Ctrl+クリックでグループに入れるノードを選択してください");return;}
    const g={id:uid(),name:"新しいグループ",color:"#8b5cf6",nodeIds:ids};graph.groups.push(g);selected=new Set([key("group",g.id)]);changed();inspect();}
  function removeSelected(){if(!selected.size)return;
    const delNodes=new Set([...selected].filter(x=>x.startsWith("node:")).map(x=>x.slice(5)));
    graph.nodes=graph.nodes.filter(n=>!delNodes.has(n.id));
    const delEdges=new Set([...selected].filter(x=>x.startsWith("edge:")).map(x=>x.slice(5)));
    graph.edges=graph.edges.filter(e=>!delEdges.has(e.id)&&!delNodes.has(e.from)&&!delNodes.has(e.to));
    const delGroups=new Set([...selected].filter(x=>x.startsWith("group:")).map(x=>x.slice(6)));
    // 明示的に削除した要素は以後のビルドでも復活させない。
    const deleted = new Set(graph.deleted);
    for (const id of [...delNodes,...delEdges,...delGroups]) {
      if (/^(a|r|g)-[0-9a-f]{24}$/.test(id)) deleted.add(id);
    }
    graph.deleted = [...deleted];
    for (const g of graph.groups) {
      g.nodeIds=g.nodeIds.filter(id=>!delNodes.has(id));
      while (delGroups.has(g.parentId)) g.parentId=lookup("group",g.parentId)?.parentId;
    }
    graph.groups=graph.groups.filter(g=>!delGroups.has(g.id) &&
      descendants(g).some(child=>!delGroups.has(child.id) && child.nodeIds.length));
    selected.clear();changed();inspect();}
  function pointAt(ev){const p=svg.createSVGPoint();p.x=ev.clientX;p.y=ev.clientY;const m=svg.getScreenCTM();return m?p.matrixTransform(m.inverse()):{x:0,y:0};}
  function moveSelection(dx,dy){const moveNodes=new Set();const moveEdges=new Set();
    for(const item of selected){const [type,id]=item.split(":");
      if(type==="node")moveNodes.add(id);
      if(type==="edge"){const e=lookup("edge",id);if(e){moveNodes.add(e.from);moveNodes.add(e.to);moveEdges.add(id);}}
      if(type==="group"){const g=lookup("group",id);if(!g)continue;const members=new Set(descendants(g).flatMap(child=>child.nodeIds));
        members.forEach(i=>moveNodes.add(i));
        graph.edges.forEach(e=>{if(members.has(e.from)&&members.has(e.to))moveEdges.add(e.id);});}
    }
    for(const n of graph.nodes)if(moveNodes.has(n.id)){n.x+=dx;n.y+=dy;}
    for(const e of graph.edges)if(moveEdges.has(e.id))for(const p of e.waypoints){p.x+=dx;p.y+=dy;}
  }
  svg.addEventListener("pointerdown",ev=>{
    if(ev.button!==0)return;
    const el=ev.target.closest("[data-kind]");const kind=el?.getAttribute("data-kind")||"background";
    const id=el?.getAttribute("data-id");
    if (!published || drag || !ev.isPrimary) return;
    if (tools.hidden) {
      drag = {kind:"pan", last:pointAt(ev), x:ev.clientX, y:ev.clientY,
        url:kind==="node" ? articleUrl(lookup("node",id)) : null, moved:false};
      svg.setPointerCapture(ev.pointerId);
      ev.preventDefault();
      return;
    }
    if(action==="connect"){
      if(kind!=="node"){statusText("接続したい2つのノードを順にクリックしてください");return;}
      if(!edgeStart){edgeStart=id;statusText("接続先のノードをクリックしてください");}
      else{const e={id:uid(),from:edgeStart,to:id,type:"undirected",label:"",waypoints:[]};graph.edges.push(e);edgeStart=null;action=null;$("graph-connect").classList.remove("active");selected=new Set([key("edge",e.id)]);changed();inspect();}
      return;
    }
    const p=pointAt(ev);
    if(kind==="waypoint"){
      selected=new Set([key("edge",id)]);inspect();draw();drag={kind:"waypoint",id,index:Number(el.getAttribute("data-index")),last:p,moved:false};
    }else if(kind==="background"){
      if(!ev.ctrlKey&&!ev.metaKey){selected.clear();inspect();draw();}
      drag={kind:"pan",last:p,moved:false};
    }else if(["node","edge","group"].includes(kind)){
      const was=selected.has(key(kind,id));select(kind,id,ev.ctrlKey||ev.metaKey);
      if(ev.ctrlKey||ev.metaKey){drag=null;return;}
      if(was||selected.has(key(kind,id)))drag={kind:"selection",last:p,moved:false};
    }
    if(drag){svg.setPointerCapture(ev.pointerId);ev.preventDefault();}
  });
  svg.addEventListener("pointermove",ev=>{
    if(!drag || !ev.isPrimary)return;
    if (tools.hidden && !drag.moved && Math.hypot(ev.clientX-drag.x,ev.clientY-drag.y)<5) return;
    const p=pointAt(ev);const dx=p.x-drag.last.x,dy=p.y-drag.last.y;
    if(Math.hypot(dx,dy)<0.05)return;
    drag.moved=true;
    if(drag.kind==="waypoint"){
      const waypoint=lookup("edge",drag.id)?.waypoints[drag.index];if(waypoint){waypoint.x+=dx;waypoint.y+=dy;e.custom=true;}
    }else if(drag.kind==="selection")moveSelection(dx,dy);
    else if(drag.kind==="pan"){view.x-=dx;view.y-=dy;}
    // viewBoxの移動はポインタの座標変換も変えるので、パンはスクリーン座標による差分が必要。
    drag.last=pointAt(ev);
    draw();
  });
  function stopDrag(ev) {
    if (!ev.isPrimary) return;
    if (drag?.moved && drag.kind!=="pan") save();
    if (tools.hidden && drag?.url && ev.type==="pointerup" && !drag.moved &&
        Math.hypot(ev.clientX-drag.x,ev.clientY-drag.y)<5) window.open(drag.url,"_blank","noopener,noreferrer");
    drag=null;
  }
  svg.addEventListener("keydown", ev => {
    if (!tools.hidden || ev.key !== "Enter") return;
    const url=articleUrl(lookup("node",ev.target.dataset.id));
    if (url) window.open(url,"_blank","noopener,noreferrer");
  });
  svg.addEventListener("pointerup",stopDrag);svg.addEventListener("pointercancel",stopDrag);
  svg.addEventListener("wheel",ev=>{
    ev.preventDefault();const p=pointAt(ev);const zoom=ev.deltaY>0?1.12:1/1.12;
    const w=Math.max(view.w*zoom,250);const ratio=w/view.w;
    view={x:p.x-(p.x-view.x)*ratio,y:p.y-(p.y-view.y)*ratio,w,h:view.h*ratio};draw();
  },{passive:false});
  inspector.addEventListener("input",ev=>{
    if(selected.size!==1)return;const [type,id]=[...selected][0].split(":");const item=lookup(type,id);if(!item)return;
    const field=ev.target?.dataset.field;if(field){item[field]=field==="size"?clamp(Number(ev.target.value),80,300):ev.target.value;
      if(type==="node" && field==="label") item.customLabel=true;
      if(type==="edge" || type==="group") item.custom=true;
      if(field==="size")$("graph-node-size").textContent=`${fontSize(item)}px`;
      changed();
    }
  });
  inspector.addEventListener("change",ev=>{
    // 通常の入力欄は input イベントで更新済み。
    // blur に伴う change で別の選択項目を誤更新しない。
    if (ev.target.dataset.field) return;
    const nodeId=ev.target.dataset.nodeId;if(!nodeId||selected.size!==1)return;
    const [type,id]=[...selected][0].split(":");if(type!=="group")return;
    const group=lookup(type,id);
    if(ev.target.checked&&!group.nodeIds.includes(nodeId))group.nodeIds.push(nodeId);
    if(!ev.target.checked){if(group.nodeIds.length===1 && !graph.groups.some(g=>g.parentId===id)){ev.target.checked=true;statusText("グループには最低1つのノードが必要です");return;}group.nodeIds=group.nodeIds.filter(n=>n!==nodeId);}
    if (group.path) lookup("node",nodeId).customGroup=true;
    group.custom=true;
    changed();
  });
  inspector.addEventListener("click",ev=>{
    if(ev.target.id!=="graph-add-waypoint"||selected.size!==1)return;
    const [type,id]=[...selected][0].split(":");if(type!=="edge")return;
    const edge=lookup(type,id);const pts=route(edge),mid=middle(pts);
    edge.custom=true;
    edge.waypoints.push({x:mid.x,y:mid.y});changed();inspect();
  });
  $("graph-add-node").addEventListener("click",newNode);
  $("graph-connect").addEventListener("click",()=>{action=action==="connect"?null:"connect";edgeStart=null;$("graph-connect").classList.toggle("active",action==="connect");statusText(action?"始点と終点のノードをクリックしてください":"エッジ追加を中止しました");});
  $("graph-add-group").addEventListener("click",newGroup);
  $("graph-delete").addEventListener("click",removeSelected);
  function fitViewport() {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const height = view.w * rect.height / rect.width;
    view.y += (view.h - height) / 2;
    view.h = height;
    draw();
  }
  function resetView() {
    const boxes = graph.groups.map(groupRect).filter(Boolean);
    for (const n of graph.nodes) boxes.push({x:n.x-nodeWidth(n)/2,y:n.y-nodeHeight(n)/2,
      right:n.x+nodeWidth(n)/2,bottom:n.y+nodeHeight(n)/2});
    if (!boxes.length) { view={x:0,y:0,w:1200,h:760}; fitViewport(); return; }
    const left=Math.min(...boxes.map(b=>b.x)), right=Math.max(...boxes.map(b=>b.right));
    const top=Math.min(...boxes.map(b=>b.y)), bottom=Math.max(...boxes.map(b=>b.bottom));
    const ratio=svg.clientWidth/svg.clientHeight;
    const w=Math.max(600,right-left+100,(bottom-top+140)*ratio)*1.12;
    view={x:(left+right-w)/2,y:(top+bottom-w/ratio)/2,w,h:w/ratio};
    draw();
  }
  $("graph-view").addEventListener("click",resetView);
  window.addEventListener("resize",fitViewport);
  function togglePanel(button, panel, open) {
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  }
  const menuButton=$("graph-menu-toggle"), menu=$("graph-menu");
  const editButton=$("graph-edit-toggle"), tools=$("graph-tools");
  menuButton.addEventListener("click",()=>togglePanel(menuButton,menu,menu.hidden));
  editButton.addEventListener("click",()=>{
    togglePanel(editButton,tools,tools.hidden);
    action=null; edgeStart=null; drag=null; selected.clear();
    $("graph-connect").classList.remove("active");
    draw();inspect();
  });
  document.addEventListener("pointerdown",ev=>{
    if (!menu.hidden && !menu.contains(ev.target) && !menuButton.contains(ev.target))
      togglePanel(menuButton,menu,false);
  });
  window.addEventListener("keydown",ev=>{
    if(ev.key==="Escape"&&!menu.hidden)togglePanel(menuButton,menu,false);
  });
  $("graph-export").addEventListener("click",()=>{
    const blob=new Blob([JSON.stringify(graph,null,2)+"\n"],{type:"application/json"});
    const url=URL.createObjectURL(blob),link=document.createElement("a");link.href=url;link.download="graph.json";document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1500);
    statusText("graph.json をダウンロードしました");
  });
  $("graph-reset").addEventListener("click",()=>{
    if(!confirm("ブラウザ内の下書きを破棄して、GitHubに公開済みのグラフへ戻しますか？"))return;
    graph=normalize(JSON.parse(published));selected.clear();localStorage.removeItem(STORE);draw();inspect();statusText("公開版へ戻しました");
  });
  $("graph-publish").addEventListener("click",async()=>{
    const json=JSON.stringify(graph,null,2)+"\n";
    const copying = navigator.clipboard.writeText(json);
    // ポップアップがブロックされないようクリック直後に編集画面を開く。
    window.open("https://github.com/ctenidium28/ledger/edit/main/content/graph.json","_blank","noopener,noreferrer");
    try{await copying;statusText("JSONをコピーしました。GitHubの編集画面に貼り付けてコミットしてください");}
    catch{statusText("コピーに失敗しました。「JSON出力」で保存してGitHubへアップロードしてください");}
  });
  window.addEventListener("keydown",ev=>{
    if(!tools.hidden && (ev.key==="Delete"||ev.key==="Backspace")&&!/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName||"")){ev.preventDefault();removeSelected();}
    if(ev.key==="Escape"&&action==="connect"){action=null;edgeStart=null;$("graph-connect").classList.remove("active");statusText("操作を中止しました");}
  });
  async function init(){
    editButton.disabled=true;
    try {
      const response=await fetch("./data/graph.json",{cache:"no-store"});
      if (!response.ok) throw new Error("HTTP "+response.status);
      graph=normalize(await response.json());
      // グラフそのものだけを比較。記事の本文・ビルド日時・コミット ID は含めない。
      published=JSON.stringify(graph);
    } catch (error) {
      editButton.textContent="グラフを取得できませんでした";
      console.error(error);
      return;
    }
    try {
      const saved=JSON.parse(localStorage.getItem(STORE));
      if (saved?.published===published) graph=normalize(saved.graph);
      else if (saved) {
        localStorage.removeItem(STORE);
        statusText("公開グラフが更新されたため、以前の下書きを破棄しました");
      }
    } catch (error) {statusText("保存済み下書きの読み込みに失敗しました");}
    editButton.disabled=false;
    resetView();inspect();
  }
  init();
})();
