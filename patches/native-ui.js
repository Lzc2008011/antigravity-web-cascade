  // Reuse Antigravity's own markdown renderer. Never replace React's message tree.
  document.getElementById('wc-probe')?.remove();
  const disposeCascade = (() => {
    const style=document.createElement('style');
    style.textContent=[
      '[data-wc-muted]{display:none!important}',
      '[data-wc-panel]{max-height:none!important;height:auto!important;overflow:visible!important;padding:0!important;border:0!important;background:none!important}',
      '[data-wc-reply]{margin:6px 0 10px!important;padding:11px 16px 13px!important;min-width:0;overflow-wrap:anywhere;color:inherit;border:1px solid color-mix(in srgb,currentColor 9%,transparent);border-radius:16px;background:color-mix(in srgb,var(--background,#fff) 80%,transparent);box-shadow:0 3px 12px #00000007}',
      '[data-wc-reply] [data-wc-text]{font-size:14px!important;line-height:1.65!important;color:var(--foreground,inherit)!important;opacity:1!important}',
      '[data-wc-reply] > header{display:flex;align-items:center;gap:8px;font-size:11px;opacity:.8;margin:0 0 7px}',
      '[data-wc-reply] > header span:before{content:"";display:inline-block;width:6px;height:6px;background:#629177;border-radius:50%;margin-right:7px;vertical-align:2px}',
      '[data-wc-reply] > header button{margin-left:auto;cursor:pointer;font:inherit;color:inherit;padding:2px 7px;border-radius:6px}',
      '[data-wc-reply] > header button:hover{background:color-mix(in srgb,currentColor 9%,transparent)}'
    ].join('\n');
    document.head.append(style);
    const tried=new WeakMap(), rendered=new Map(), mark='[External Cascade Assistant Reply]';
    const clear=(row)=>{
      const entry=rendered.get(row);if(!entry)return;
      entry.header.remove();
      for(const [node,attr] of entry.attrs)node.removeAttribute(attr);
      rendered.delete(row);
    };
    function scan(){
      for(const [row,r] of rendered){
        if(!row.isConnected||!r.header.isConnected||!r.p.isConnected||r.p.textContent!==r.sig||r.path!==location.pathname)clear(row);
      }
      for(const row of document.querySelectorAll('[data-testid="system-message-row"]')){
        if(rendered.has(row))continue;
        const turn=row.closest('[data-testid="agent-response"]');
        const btn=row.querySelector('button');
        if(!turn||!btn||!/^\s*Hook\s+Json\s+PreInvocation\s*$/i.test(btn.textContent))continue;
        const p=[...row.querySelectorAll('p')].find(n=>n.textContent.includes(mark));
        if(!p){
          if(!row.textContent.includes(mark)&&tried.get(row)!==location.pathname&&!row.querySelector('p,pre')&&btn.getAttribute('aria-expanded')!=='true'){
            tried.set(row,location.pathname);
            btn.click();
            setTimeout(()=>{
              if(!disposed&&btn.isConnected&&!row.textContent.includes(mark)&&row.querySelector('p,pre')&&tried.get(row)===location.pathname)btn.click();
            },380);
          }
          continue;
        }
        const title=p.textContent.split(mark)[1]?.trim()||'';
        const match=/^(?:【接力 · ([^】\n]+)】|⚡\s*外部池(?:优先)?响应（((?:Gemini Web|AI Studio) · Neon)[^\n]*)$/.exec(title);
        if(!match||!p.nextElementSibling)continue;
        const header=document.createElement('header'), label=document.createElement('span'), copy=document.createElement('button');
        const attrs=[];
        const set=(node,attr)=>{node.setAttribute(attr,'');attrs.push([node,attr])};
        label.textContent=match[1]||match[2];copy.type='button';copy.textContent='复制正文';
        copy.onclick=async()=>{
          const text=p.parentElement?.innerText?.trim()||'';
          try{await navigator.clipboard.writeText(text);copy.textContent='已复制'}catch{copy.textContent='请选中正文复制'}
          setTimeout(()=>copy.textContent='复制正文',1500);
        };
        header.append(label,copy);
        set(row,'data-wc-reply');set(p,'data-wc-muted');set(btn,'data-wc-muted');
        for(let el=p.parentElement;el&&el!==row;el=el.parentElement){
          set(el,'data-wc-text');
          if(el.matches('.overflow-y-auto,.overflow-hidden,[class*="max-h-"]'))set(el,'data-wc-panel');
        }
        if(match[2]){
          let el=row;
          while(el&&el!==turn){
            const sib=el.nextElementSibling;
            if(sib&&sib.textContent.includes(title)&&!sib.querySelector('[data-testid="system-message-row"],[data-testid="planner-response-text"]')){
              set(sib,'data-wc-muted');break;
            }
            el=el.parentElement;
          }
        }
        row.prepend(header);
        rendered.set(row,{header,attrs,p,sig:p.textContent,path:location.pathname});
      }
    }
    let timer;
    const queue=()=>{if(!timer)timer=setTimeout(()=>{timer=0;if(!disposed)scan()},70)};
    const mo=new MutationObserver(changes=>{if(changes.some(c=>c.target.nodeType===1&&(c.target.closest?.('[data-testid="agent-response"]')||[...c.addedNodes].some(n=>n.nodeType===1&&(n.matches?.('[data-testid="system-message-row"],[data-testid="agent-response"]')||n.querySelector?.('[data-testid="system-message-row"]'))))))queue()});
    mo.observe(document.body,{childList:true,subtree:true});queue();
    return ()=>{mo.disconnect();clearTimeout(timer);for(const row of rendered.keys())clear(row);style.remove()};
  })();

