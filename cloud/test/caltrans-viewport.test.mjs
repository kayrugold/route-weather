import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html=readFileSync(new URL('../../assets/index.html',import.meta.url),'utf8');
const load=html.slice(html.indexOf('async function loadStatewide('),html.indexOf('function pauseTimeline('));

test('regional QuickMap fetches and paints winter controls with high-volume layers gated',async()=>{
  const items=[{type:'chain',code:'R-2',district:10,lat:38.7,lon:-120.08}];
  const calls=[];
  const sandbox=vm.createContext({
    map:{getZoom:()=>7}, loadingRoads:false, roadOverlayEnabled:true, activeStateRoad:'CA', loadingChp:false,
    viewportCaDistricts:()=>[10], roadFilterEnabled:kind=>kind!=='incident', districtFeeds:new Map(),
    updateRoadOverlayControls(){}, queueViewportRoads(){}, itemRoadKind(){}, $:()=>({}), tab:'route',
    fetchCaliforniaRoadBatch:async(district,feeds)=>{
      calls.push([district,feeds]);
      return {items:district===10?items:[],failures:[]};
    },
  });
  vm.runInContext(load,sandbox);
  await sandbox.loadStatewide();
  assert.deepEqual(calls[0],[10,'cc,lcs']);
  assert.equal(calls.length,12);
  assert.ok(calls.every(([,feeds])=>feeds==='cc,lcs'));
  assert.equal(sandbox.roadData[0],items[0]);
});
