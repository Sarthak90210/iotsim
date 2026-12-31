three-gpu-pathtracer 0.0.24 (MIT) and three-mesh-bvh 0.9.8 (MIT), from their npm packages (build/index.module.js and LICENSE).
Only change: imports of three-mesh-bvh and of three's Pass.js are relative paths, so no new import-map entry is needed
and the worker in web/raytrace.worker.js (which has no import map) can load three-mesh-bvh.
Local patch: renamed deprecated `maxLeafTris` to `maxLeafSize`, and guarded unused `evalIridescence` / `sheen` calls behind `> 0.0` checks.
