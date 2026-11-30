import assert from 'node:assert/strict';
import test from 'node:test';
import '../../assets/road-display.js';

const {iconSize,reportsAtPoint,isVisibleAtZoom,minZoomForKind,clusterCellSize}=globalThis.routeWeatherRoadDisplay;

test('road icons stay small at regional zoom while closures are more prominent',()=>{
  assert(iconSize('cctv',7)<iconSize('cctv',14));
  assert(iconSize('cctv',9)<iconSize('full',9));
  assert(iconSize('full',18)<29);
});

test('zoom-aware visibility hides high-volume advisory icons when zoomed out while keeping chain controls and hazards visible',()=>{
  assert.equal(minZoomForKind('chain'),0);
  assert.equal(minZoomForKind('full'),0);
  assert.equal(minZoomForKind('cctv'),10);
  assert.equal(minZoomForKind('cms'),10);
  assert.equal(minZoomForKind('rwis'),10);
  assert.equal(isVisibleAtZoom('chain',6),true);
  assert.equal(isVisibleAtZoom('full',6),true);
  assert.equal(isVisibleAtZoom('lane',7),true);
  assert.equal(isVisibleAtZoom('cctv',8),false);
  assert.equal(isVisibleAtZoom('cms',9),false);
  assert.equal(isVisibleAtZoom('cctv',10),true);
  assert.equal(isVisibleAtZoom('cms',12),true);
  assert(clusterCellSize(6)>clusterCellSize(9));
  assert(clusterCellSize(9)>clusterCellSize(11));
  assert.equal(clusterCellSize(12),0);
});

test('tapping overlapping or cell-grouped icons returns all nearby reports in priority order',()=>{
  const camera={kind:'cctv',title:'Camera'};
  const closure={kind:'full',title:'Closure'};
  const chain={kind:'chain',title:'SR-4 Chain Control'};
  const distant={kind:'cms',title:'Distant sign'};
  const points=[
    {x:100,y:200,size:14,item:camera},
    {x:104,y:199,size:17,item:closure,items:[closure,chain]},
    {x:140,y:200,size:14,item:distant}
  ];
  assert.deepEqual(reportsAtPoint(points,100,200).map(item=>item.title),['Closure','SR-4 Chain Control','Camera']);
  assert.deepEqual(reportsAtPoint(points,140,200).map(item=>item.title),['Distant sign']);
  assert.deepEqual(reportsAtPoint(points,0,0),[]);
});

test('road notices distinguish typed hazards and CHP activity',()=>{
  const {hazardKind}=globalThis.routeWeatherRoadDisplay;
  assert.equal(hazardKind({title:'1179-Trfc Collision-1141 Enrt',source:'CHP'}),'collision');
  assert.equal(hazardKind({title:'Traffic hazard',source:'CHP'}),'police');
  assert.equal(hazardKind({title:'Debris in road',source:'My report'}),'debris');
  assert.equal(hazardKind({title:'Stopped vehicle',source:'My report'}),'stopped');
  assert.equal(hazardKind({title:'Road blocked',source:'My report'}),'full');
});

test('winter controls keep a readable icon even on the regional map',()=>{
  assert(iconSize('chain',6)>=22);
  assert(iconSize('hold',6)>iconSize('lane',6));
  assert(iconSize('chain',6)>iconSize('full',6));
});
