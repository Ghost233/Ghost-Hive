# run-owner-convert (#213)

离线验证执行单与汇总单双向转换：运行 #213 单元/集成/对抗测试与相关既有回归，并用真实 `npm pack` 打包后解包动态导入 `lib/owner/convert.js`，验证嵌套目录离线打包与加载。

```sh
node scripts/run-owner-convert/run.mjs          # 使用并清理系统临时目录
node scripts/run-owner-convert/run.mjs --out /tmp/owner-convert-check --keep
```

退出码 `0` 表示全部测试与打包加载通过，非 `0` 表示至少一步失败（stdout 输出各步命令、退出码与 TAP 汇总）。
