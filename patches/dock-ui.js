
    const wc=telemetry?.cascadeDock||{};
    const routeError=wc.routeError||'';
    const routeState=wc.routeState||{};
    const lastRoute=wc.lastRoute||wc.route||null;
    const web=wc.web||{}, studio=wc.studio||{};
    const proxyStatus=wc.proxyStatus||null;
    const magpie=wc.magpie||{};
    const routeMode=routeState.mode||'auto';
    const routeProvider=routeState.provider||'web';
    const routeModel=routeState.model||'gemini-4-neon';
    const routeSearch=routeState.search!==false;
    const probe=wc.probe||routeState.probe||{};
    const sessionInfo=routeState.session||{};
    const sessionBound=Boolean(sessionInfo.bound);
    const routeIsDefault=routeState.isDefault!==undefined?Boolean(routeState.isDefault):!sessionBound;
    const scopeLabel=routeError?'':(wc.cid?(sessionBound?'独立绑定':'继承默认'):'全局默认');
    const noSessionDraft=!routeError&&!wc.cid;
    const timeText=at=>at?new Date(at).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'}):'';
    const modelLabel=id=>{
      const hit=[...(web.models||[]),...(studio.models||[])].find(m=>m.id===id);
      if(hit?.label)return hit.label;
      if(id==='gemini-4-neon')return 'Neon';
      if(id==='gemini-4-hydrogen')return 'Hydrogen';
      if(id==='gemini-helium')return 'Helium';
      return String(id||'模型').replace(/^gemini-(?:\d+(?:\.\d+)?-)?/i,'').replace(/-search$/i,'').replace(/[-_]+/g,' ').replace(/\b\w/g,c=>c.toUpperCase());
    };
    const modelMini=id=>id==='gemini-4-hydrogen'?'H2':id==='gemini-helium'?'He':id==='gemini-4-neon'?'Ne':modelLabel(id).slice(0,2);
    const defaultRoute=routeState.default||{};
    const defaultName=(()=>{
      if(!defaultRoute.mode)return '';
      if(defaultRoute.mode==='native'||defaultRoute.provider==='native')return '反重力原生';
      return (defaultRoute.provider==='studio'?'Studio · ':'Web · ')+modelLabel(defaultRoute.model)+
        (defaultRoute.mode==='auto'?'（自动）':'');
    })();
    const providerName=routeProvider==='studio'?'Studio':routeProvider==='web'?'Web':'原生';
    const lockedStudio=routeMode==='locked'&&routeProvider==='studio';
    const lockedWeb=routeMode==='locked'&&routeProvider==='web';
    const lockedNative=routeMode==='native'||routeProvider==='native';
    const current=lockedStudio?'studio':lockedWeb?'web':lockedNative?'native':'';
    const routeLabel=modelLabel(routeModel);
    const studioModels=studio.models||[];
    const studioReady=studioModels.filter(m=>m.state==='可用').length;
    const studioSummary=(()=>{
      if(lockedStudio&&studioModels.some(m=>m.id===routeModel&&m.state==='结果未知'))return '结果未知';
      if(studioReady)return lockedStudio
        ?routeLabel+(routeSearch?' (联网)':' (未联网)')
        :studioReady+'/'+studioModels.length+' 可用';
      if(studioModels.some(m=>m.state==='测连中'))return '测连中…';
      if(!studioModels.length||studioModels.some(m=>!['冷却中','不可用'].includes(m.state)))return '待核对';
      const now=Date.now();
      if(!studioModels.every(m=>m.state==='冷却中'&&Number.isFinite(m.until)&&m.until>now))return '无可用';
      const first=Math.min(...studioModels.map(m=>m.until));
      return '无可用 ('+fmtDockReset(new Date(first).toISOString()).split(' · ')[0]+')';
    })();
    const webQuotaSummary=(()=>{
      const slots=web.slots||[];
      if(!slots.length)return '暂缺配额';
      return slots.slice(0,2).map(w=>w.label+' '+Math.round(Math.max(0,Math.min(100,Number(w.pct)||0)))+'%').join(' · ');
    })();
    const webSummary=(()=>{
      const parts=[];
      if(lockedWeb)parts.push(routeLabel);
      if(web.retry)parts.push('重试 '+timeText(web.retry));
      else if(web.stale)parts.push('缓存 '+timeText(web.at));
      parts.push(webQuotaSummary);
      return parts.filter(Boolean).join(' · ')||'待核对';
    })();
    const magpieState=magpie.state||'error';
    const magpieConnected=magpieState==='connected';
    const magpieAction=magpie.action||(magpieConnected?'disconnect':'reconnect');
    const magpieModel=magpieConnected
      ?(magpie.model||'未记录模型')
      :(magpie.reconnectModel||magpie.savedModel||'未记录模型');
    const magpieStatus=magpieState==='error'
      ?'状态异常'
      :magpieConnected
        ?'已接入'
        :'已脱离 · 纯原生';
    const magpieActionLabel=magpieConnected?'移出 Magpie':'重新接入';
    const magpieConfirming=wcMagpieConfirmation===magpieAction;
    const magpieConfirmLabel=magpieConnected?'确认移出':'确认重连';
    const magpieBusy=Boolean(wcMagpieBusy);
    const magpieBlocked=Boolean(magpie.error||magpie.inflight||magpieBusy);
    const magpieHint=magpie.error
      ||(magpie.inflight?(magpie.inflightError||'有外部请求在途，等待完成后再切换'):'')
      ||(magpieConnected?'当前沿用 Magpie 模型接力':'当前不经过 Magpie，Beautify 面板仍可随时重连');
    const routeWithSearch=lockedStudio&&routeSearch?' (联网)':'';
    const routeModeLabel=routeError?'接力已停止':wc.enabled===false?'接力已关':lockedNative?'原生直通':routeMode==='locked'?'已锁':'自动接力';
    const autoName=lastRoute?.label||(lastRoute?.key==='studio'?'AI Studio':lastRoute?.key==='web'?'Gemini Web':lastRoute?.key==='native'?'反重力原生':'Gemini Web');
    const routeName=routeError||(lockedNative?'反重力原生':routeMode==='locked'?(providerName+' · '+routeLabel+routeWithSearch):autoName);
    const routeTitle=routeModeLabel+' · '+routeName+(routeState.updatedAt?'  '+timeText(routeState.updatedAt):'')+
      (scopeLabel?'&#10;当前会话：'+scopeLabel:'')+
      (noSessionDraft?'&#10;未进入具体会话：模型操作将更新全局默认':'')+
      (defaultName?'&#10;全局默认：'+defaultName:'')+
      (lastRoute?.at?'&#10;最近回复：'+(lastRoute.label||lastRoute.key)+'  '+timeText(lastRoute.at):'')+
      (routeError?'':'&#10;自动接力沿用当前配置中的路由设置');
    const wcMini=routeError?'路由异常':wc.enabled===false?'接力已关':lockedNative?'原生':routeMode==='locked'
      ?(routeProvider==='studio'?'Studio·'+modelMini(routeModel):'Web·'+routeLabel)
      :'自动';
    const probeRelevant=routeMode==='locked'&&probe.modelId&&(
      (routeProvider==='studio'&&String(probe.modelId).startsWith('ai-studio/'+routeModel))||
      (routeProvider==='web'&&probe.modelId==='gemini-web/'+routeModel)
    );
    const probeAlert=probeRelevant&&['probing','ok','cooldown','error','unknown'].includes(probe.status);
    const wcMiniAlert=Boolean(routeError)||probeAlert&&['cooldown','error','unknown'].includes(probe.status);
    const syncCascadeProxyCountdown=root=>{
      if(wcProxyTimer){clearInterval(wcProxyTimer);wcProxyTimer=0;}
      if(!proxyStatus?.inCooldown||!(Number(proxyStatus.cooldownUntil)>Date.now()))return;
      let refreshed=false;
      const paint=()=>{
        const left=Math.max(0,Math.ceil((Number(proxyStatus.cooldownUntil)-Date.now())/1000));
        const node=root.querySelector('[data-wc-proxy-countdown]');
        if(node)node.textContent='剩 '+left+'s';
        if(left===0&&!refreshed){
          refreshed=true;
          if(wcProxyTimer){clearInterval(wcProxyTimer);wcProxyTimer=0;}
          invokeSidecar({action:'refreshTelemetry'});
        }
      };
      paint();
      if(!refreshed)wcProxyTimer=setInterval(paint,1000);
    };
    const bindCascadeDockActions=root=>{
      for(const el of root.querySelectorAll('[data-wc-act]')){
        el.onclick=event=>{
          event.stopPropagation();
          const act=el.getAttribute('data-wc-act');
          if(act==='set-default'&&el.disabled)return;
          if(act==='toggle-studio'||act==='toggle-web'){
            const isWeb=act==='toggle-web';
            if(isWeb)wcWebCollapsed=!wcWebCollapsed;
            else wcStudioCollapsed=!wcStudioCollapsed;
            const collapsed=isWeb?wcWebCollapsed:wcStudioCollapsed;
            el.setAttribute('aria-expanded',String(!collapsed));
            const body=root.getElementById(isWeb?'wcWebBody':'wcStudioBody');
            if(body)body.hidden=collapsed;
            try{
              localStorage.setItem(isWeb?'wc.web.collapsed':'wc.studio.collapsed',String(collapsed));
            }catch{}
          }
          else if(act==='magpie-toggle'){
            if(el.disabled||wcMagpieBusy)return;
            const action=el.getAttribute('data-wc-magpie-action')||'';
            if(wcMagpieConfirmation!==action){
              wcMagpieConfirmation=action;
              el.textContent=action==='disconnect'?'确认移出':'确认重连';
              el.classList.add('wc-confirm');
              return;
            }
            wcMagpieConfirmation='';
            wcMagpieBusy=true;
            el.disabled=true;
            el.textContent='切换中…';
            invokeSidecarAsync({
              action:'cascadeMagpieToggle',confirm:true,expectedAction:action,
            },45000).then(result=>{
              wcMagpieBusy=false;
              if(!result?.ok){
                el.disabled=false;
                el.textContent=el.getAttribute('data-wc-label')||'重试';
                el.classList.remove('wc-confirm');
                showToast(result?.error||'Magpie 切换失败，请刷新后重试',true);
                return;
              }
              showToast(result.action==='disconnect'
                ?'已移出 Magpie；Antigravity 将自动关闭并重启'
                :'已重新接入 Magpie；Antigravity 将自动关闭并重启');
              invokeSidecar({action:'refreshTelemetry'});
            }).catch(()=>{
              wcMagpieBusy=false;
              el.disabled=false;
              el.textContent=el.getAttribute('data-wc-label')||'重试';
              el.classList.remove('wc-confirm');
              showToast('Magpie 切换结果未知，请刷新状态',true);
            });
          }
          else if(!routeError){
            const actions={
              'select-model':'cascadeSelectModel',auto:'cascadeSetAuto','set-default':'cascadeSetDefault',
              probe:'cascadeProbe','toggle-search':'cascadeToggleSearch',
            };
            if(!Object.hasOwn(actions,act))return;
            invokeSidecarAsync({
              action:actions[act],revision:routeState.revision,
              ...(wc.cid?{cid:wc.cid}:{}),
              provider:el.getAttribute('data-wc-provider'),
              model:el.getAttribute('data-wc-model')||undefined,
            },act==='probe'?40000:5000).then(result=>{
              if(!result?.ok)showToast(result?.error||'接力操作失败，请刷新后重试',true);
              else if(act==='set-default')showToast(result.alreadyDefault
                ?(result.message||'已是默认')
                :(result.message||'已设为默认，仅影响新会话'));
              else if(!wc.cid&&['select-model','auto','toggle-search'].includes(act))
                showToast('当前未进入具体会话，已更新全局默认');
            }).catch(()=>showToast('接力操作结果未知，请刷新状态',true));
          }
        };
      }
    };
