import {bindings, defineConfig, exports} from 'cf/config';

export default defineConfig({
  worker: {
    name: 'route-weather',
    compatibilityDate: '2026-11-21',
    entrypoint: './cloud/index.mjs',
    workersDev: true,
    assets: {runWorkerFirst: ['/', '/*.html', '/api/*', '/app-api/*']},
    env: {
      ASSETS: bindings.assets(),
      TOMTOM_API_KEY: bindings.secret(),
      QUOTA: bindings.durableObject({worker: 'route-weather', exportName: 'TripQuota'}),
      ROAD_REPORTS: bindings.durableObject({worker: 'route-weather', exportName: 'RoadReports'}),
      CLIENT_RATE: bindings.rateLimit({namespace: '10201', simple: {limit: 60, period: 60}}),
      REPORT_WRITE_RATE: bindings.rateLimit({namespace: '10202', simple: {limit: 10, period: 60}}),
      STUDIO_TRAFFIC: bindings.text('on'),
      REPORT: bindings.worker({worker: 'route-weather', exportName: 'report'}),
    },
    exports: {
      TripQuota: exports.durableObject({storage: 'sqlite'}),
      RoadReports: exports.durableObject({storage: 'sqlite'}),
    },
    observability: {
      enabled: true,
      redactQueryString: true,
      logs: {enabled: true, invocationLogs: false},
      traces: {enabled: true, headSamplingRate: 0},
    },
  },
});
