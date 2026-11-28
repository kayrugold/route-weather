(() => {
  const browserFetch=window.fetch.bind(window);
  const bridge=window.AndroidRoute;
  window.isRouteWeatherAndroid=Boolean(bridge);
  if(!bridge){
    window.routeProviderFetch=browserFetch;
    window.AndroidRoute={wifi:()=>false,hasCompass:()=>false,
      driving(){},compassPosition(){},openLocationSettings(){}};
    return;
  }
  const serviceOrigin=bridge.serviceOrigin?.()||'';
  const sharedEndpoint=/^\/api\/(search|route|nearest-road|incidents|truck-network|provider-status|traffic\/.*)$/;
  const pending=new Map();
  let nextRequest=0;
  window.routeWeatherReply=(id,status,type,chunk,last)=>{
    const request=pending.get(id);
    if(!request)return false;
    request.chunks.push(chunk);
    if(last){
      const bytes=Uint8Array.from(atob(request.chunks.join('')),c=>c.charCodeAt(0));
      request.finish(new Response(bytes,{status,headers:{'content-type':type}}));
    }
    return true;
  };
  window.routeProviderFetch=(url,options={})=>new Promise((resolve,reject)=>{
    const id=++nextRequest,signal=options.signal;
    if(signal?.aborted){reject(signal.reason);return}
    const abort=()=>{pending.delete(id);reject(signal.reason)};
    signal?.addEventListener('abort',abort,{once:true});
    pending.set(id,{chunks:[],finish(response){
      signal?.removeEventListener('abort',abort);
      pending.delete(id);
      resolve(response);
    }});
    const accept=new Headers(options.headers).get('Accept')||'*/*';
    try{AndroidRoute.fetch(id,String(url),accept,Boolean(options.wifiOnly))}
    catch(error){pending.delete(id);signal?.removeEventListener('abort',abort);reject(error)}
  });
  const LIE_FI_TIMEOUTS={'/api/search':4500,'/api/route':6500,'/api/nearest-road':3500,'/api/provider-status':3000};
  let lieFiUntil=0,lastFallbackNotice=0;
  window.addEventListener('online',()=>{lieFiUntil=0});
  function offlineUnavailableResponse(pathname){
    const needsPkg=pathname==='/api/search'||pathname==='/api/route'||pathname==='/api/nearest-road';
    const msg=needsPkg
      ?'You appear to be offline and no offline map package is installed for this area. Reconnect to the internet, or download an offline package in Menu → Offline maps & routing.'
      :'No internet connection. Reconnect to the internet and try again.';
    return Response.json({error:msg,offline:true},{status:503});
  }
  function isDeviceOffline(){
    try{
      if(typeof bridge.hasInternet==='function')return !bridge.hasInternet();
    }catch{}
    return navigator.onLine===false;
  }
  function offlineFallbackFor(offline,pathname,searchParams,reason){
    if(!offline||offline.getMode()==='online')return null;
    const st=offline.getStatus();
    let res=null;
    if(pathname==='/api/search'&&st.hasSearch)res=offline.search(searchParams);
    else if(pathname==='/api/route'&&st.hasRouting)res=offline.route(searchParams);
    else if(pathname==='/api/nearest-road'&&st.hasRouting)res=offline.nearestRoad(searchParams);
    else if(pathname==='/api/provider-status'&&st.hasSearch){
      res=Response.json({studioTraffic:false,placesSearch:true,offlineReady:true});
    }
    if(res&&reason){
      lieFiUntil=Date.now()+45000;
      const now=Date.now();
      if(now-lastFallbackNotice>15000){
        lastFallbackNotice=now;
        try{window.routeWeatherOfflineFallback?.(pathname,reason)}catch{}
      }
    }
    return res;
  }
  window.fetch=(input,options)=>{
    const url=new URL(typeof input==='string'||input instanceof URL?input:input.url,location.href);
    if(url.origin===location.origin&&url.pathname.startsWith('/api/')){
      if(url.pathname==='/api/road-reports'){
        if(!serviceOrigin)return Promise.resolve(Response.json({error:'Shared reports are unavailable.'},{status:503}));
        return browserFetch(serviceOrigin+'/app-api/road-reports'+url.search,options);
      }
      if(sharedEndpoint.test(url.pathname)||(url.pathname==='/api/state-road-overlay'&&url.searchParams.get('state')==='AL')){
        const offline=window.routeWeatherOffline;
        if(url.pathname==='/api/search'&&offline?.shouldUseOffline('search')){
          return Promise.resolve(offline.search(url.searchParams));
        }
        if(url.pathname==='/api/route'&&offline?.shouldUseOffline('route')){
          return Promise.resolve(offline.route(url.searchParams));
        }
        if(url.pathname==='/api/nearest-road'&&offline?.shouldUseOffline('route')){
          return Promise.resolve(offline.nearestRoad(url.searchParams));
        }
        if(url.pathname==='/api/provider-status'&&offline?.shouldUseOffline('search')){
          return Promise.resolve(Response.json({studioTraffic:false,placesSearch:true,offlineReady:true}));
        }
        if(isDeviceOffline()||offline?.getMode()==='offline'){
          return Promise.resolve(offlineUnavailableResponse(url.pathname));
        }
        if(!serviceOrigin){
          const fallback=offlineFallbackFor(offline,url.pathname,url.searchParams,'');
          if(fallback)return Promise.resolve(fallback);
          return Promise.resolve(Response.json(
            {error:'This build needs the Route Weather service URL.'},{status:503}));
        }
        const st=offline&&offline.getMode()!=='online'?offline.getStatus():null;
        const canFallback=Boolean(st&&(
          (url.pathname==='/api/search'&&st.hasSearch)||
          ((url.pathname==='/api/route'||url.pathname==='/api/nearest-road')&&st.hasRouting)||
          (url.pathname==='/api/provider-status'&&st.hasSearch)
        ));
        if(canFallback&&Date.now()<lieFiUntil){
          const fast=offlineFallbackFor(offline,url.pathname,url.searchParams,'');
          if(fast)return Promise.resolve(fast);
        }
        let fetchOpts=options;
        let lieFiTimedOut=false,lieFiTimer=null,onOuterAbort=null;
        const lieFiMs=window.__routeWeatherLieFiTimeoutMs?.[url.pathname]??LIE_FI_TIMEOUTS[url.pathname];
        if(canFallback&&lieFiMs){
          const controller=new AbortController();
          if(options?.signal){
            if(options.signal.aborted)controller.abort(options.signal.reason);
            else{
              onOuterAbort=()=>controller.abort(options.signal.reason);
              options.signal.addEventListener('abort',onOuterAbort,{once:true});
            }
          }
          lieFiTimer=setTimeout(()=>{lieFiTimedOut=true;controller.abort(new Error('Weak signal timeout'))},lieFiMs);
          fetchOpts={...(options||{}),signal:controller.signal};
        }
        const clearLieFi=()=>{
          if(lieFiTimer){clearTimeout(lieFiTimer);lieFiTimer=null}
          if(onOuterAbort&&options?.signal)options.signal.removeEventListener('abort',onOuterAbort);
        };
        return window.routeProviderFetch(serviceOrigin+'/app-api'+url.pathname.slice(4)+url.search,fetchOpts)
          .then(async response=>{
            clearLieFi();
            if(response.ok)lieFiUntil=0;
            if(!response.ok&&response.status>=500){
              if(canFallback){
                const fb=offlineFallbackFor(offline,url.pathname,url.searchParams,'server');
                if(fb)return fb;
              }
              const ct=response.headers.get('content-type')||'';
              if(!ct.includes('application/json')){
                return isDeviceOffline()
                  ? offlineUnavailableResponse(url.pathname)
                  : Response.json({error:'Could not reach the data service (weak or dropped signal). Try again.'},{status:response.status});
              }
            }
            // Online TomTom facilities search is US-only; supplement Canada/Mexico from installed offline DBs
            if(response.ok&&url.pathname==='/api/search'&&url.searchParams.get('mode')==='facilities'&&offline&&offline.getMode()!=='online'&&offline.getStatus().hasSearch){
              const data=await response.clone().json().catch(()=>null);
              if(data&&Array.isArray(data.items)&&data.items.length===0){
                return offline.search(url.searchParams);
              }
            }
            return response;
          })
          .catch(error=>{
            clearLieFi();
            if(options?.signal?.aborted&&!lieFiTimedOut)throw error;
            if(canFallback){
              const fb=offlineFallbackFor(offline,url.pathname,url.searchParams,lieFiTimedOut?'timeout':'network');
              if(fb)return fb;
            }
            if(isDeviceOffline())return offlineUnavailableResponse(url.pathname);
            throw error;
          });
      }
      return window.routeWeatherWorker.fetch(new Request(url,options));
    }
    if(url.origin==='https://tiles.openfreemap.org')return window.routeProviderFetch(url,options);
    return browserFetch(input,options);
  };
})();
