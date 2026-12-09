# 2D 物理演示

在引擎根目录执行以下命令。

```sh
node tests/physics2d/demo/build.cjs
python3 -m http.server 48761 --bind 127.0.0.1 --directory bin/physics2d-demo
```

打开 [演示](http://127.0.0.1:48761)。每次切换后端都会加载只包含该后端的 Web 引擎构建。可视化使用实际 Cocos 碰撞体、查询结果和刚体姿态。

- 选择射线并投射，预期擦过偏离中心线的障碍。
- 在 v3 中选择圆、盒或胶囊并投射，预期命中该障碍并显示命中比例和法线。
- 在 v3 中落下胶囊，或在 v2 中落下箱形，预期落地并收到 `BEGIN_CONTACT`。
- 切换回旧 Box2D，保持射线和箱形刚体操作可用。
