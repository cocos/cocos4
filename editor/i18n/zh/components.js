module.exports = {
    components: {
        add_component: '添加组件',

        animation: {
            use_baked_animation_tips: '使用预烘焙动画，骨骼在运行时不会实时移动，如需将某些外部节点挂到指定的骨骼关节上，请使用 <ui-link value="https://docs.cocos.com/creator/manual/zh/animation/skeletal-animation.html#socket-system">Sockets 挂点系统</ui-link>。',
        },

        safe_area: {
            brief_help:
                '该组件会将所在节点的布局适配到 iPhone X 等异形屏手机的安全区域内，通常用于 UI 交互区域的顶层节点。该组件将在真机上将自动生效，在编辑器下没有效果。',
        },
        particle_system_2d: {
            sync: '同步',
            sync_tips: '同步 File 中的参数到 Custom',
            export: '导出',
            export_tips: '将自定义的粒子数据导出成 plist 文件',
        },
        prefab_link: {
            brief_help:
                '由于新的 Prefab 系统还不完善，所以旧的 Prefab 系统中和 Prefab 资源差异过大的 Prefab 无法实现自动迁移。' +
                '此组件用于保存在旧 Prefab 系统中这个节点关联的 Prefab 资源，等新的 Prefab 系统完善，会自动迁移到新的 Prefab 系统上。',
        },
        label: {
            font_style: '文本样式',
            font_style_tooltip: '文本的样式，分别对应引擎的 isBold，isItalic，isUnderline',
        },
        layer: {
            confirm_message: '是否连同修改子节点的 Layer？',
            change_children: '连同修改子节点',
            change_self: '只修改节点自身',
        },
        lightProbeGroup:{
            generateTip: '重新生成场景里的探针数据',
            generateWarnTip: '继续自动生成新探针会覆盖已有探针，该节点的已有探针数据会全部丢失，请问是否仍要继续？',
            editTip: '切换场景中的探针编辑模式',
        },
        probeVolume: {
            range: '范围',
            advanced: '高级',
            showPositions: '显示探针位置',
        },
        geometryProbeVolume: {
            rangeHint: '在场景视图移动或缩放节点即可调整范围盒。',
            showPositionsTip: '选中此节点时显示正在使用或已保存的探针布局。自动布点完成后即可查看，也可以先生成探针布局。',
            startEditorPreview: '启动场景视图预览',
            stopEditorPreview: '停止场景视图预览',
            editorPreviewTip: '在场景视图中预览间接光照。将高级设置中的 Editor Realtime Preview 设为 0 即可关闭。',
            action: '生成探针布局',
            actionTip: '根据场景几何计算探针位置，并写入 Probe Layout。清空 Probe Layout 可恢复自动布点。',
            actionPending: '正在生成探针布局…',
            actionComplete: '探针布局已更新，保存场景后保留。',
            actionFailed: '未能生成探针布局，请检查组件范围和静态几何。',
            preparing: '正在准备几何光照…',
            ready: '几何光照已在场景视图就绪。',
            unavailable: '场景视图无法启用几何光照。',
        },
        neuralProbeVolume: {
            experimental: '实验功能',
            showPositionsTip: '选中此节点时显示正在使用的探针布局，或绑定模型中保存的探针位置。',
            startEditorPreview: '启动场景视图预览',
            stopEditorPreview: '停止场景视图预览',
            editorPreviewTip: '在场景视图预览模型。将高级设置中的 Editor Realtime Preview 设为 0 即可关闭。',
            action: '训练模型',
            actionTip: '根据当前场景训练并预览模型。保存场景时写入并绑定新模型。',
            actionPending: '正在训练探针模型…',
            actionComplete: '训练完成。保存场景时写入并绑定模型。',
            actionFailed: '未能训练模型，请检查场景和 Creator 控制台。',
            correctionBake: '烘焙局部光照校正',
            correctionBakeTip: '从当前场景自动采样灯位并验证漏光校正。通过后生成独立 JSON 资产。',
            correctionPending: '正在离线烘焙光照校正…',
            correctionComplete: '校正已生成。将该资产拖入 Local Probe Correction Asset 即可应用。',
            correctionEmpty: '本次采样没有找到通过独立验证的校正。',
            correctionFailed: '校正烘焙失败，请检查 Creator 控制台。',
            none: '尚未绑定探针模型。',
            current: '已保存的模型与当前训练输入一致。',
            preview: '场景视图使用当前模型响应灯光变化。修改参与训练的几何或材质后请重新训练。',
            savedPreview: '场景视图正在使用已保存的探针模型。',
            autoRetrainPreview: '编辑停稳后，场景视图会在后台训练。预览使用内存模型，保存场景时才导入最新模型并更新绑定。',
            stale: '训练输入已变化。请重新训练模型并保存场景。',
            unverified: '这个模型没有训练指纹。请重新训练模型并保存场景。',
            unavailable: '编辑器无法检查这个模型。请打开 Creator 预览进行检查或重新训练。',
        },

        missScriptTip: "脚本编译失败，请检查报错信息并进行修正，该组件将在修正后自动还原。",

        lod: {
            applyCameraSizeTip: '应用当前场景中此节点的屏幕比例于此 LOD 层级，如果当前屏占比小于下一层 LOD 比例，将应用为可以应用的最小值（下一层级比例），<br/>如果当前屏占比大于上一层 LOD 比例，将应用为可以应用的最大值（上一层级比例）',
            applyCameraSizeLessThanMinimum: '当前屏占比小于目前层级能使用的最小值，无法设置，设置为目前层级能使用的最小值。请更新更低 LOD 层级的屏幕尺寸之后再次尝试。',
            applyCameraSizeGreaterThanMaximum: '当前屏占比大于目前层级能使用的最大值，无法设置，设置为目前层级能使用的最大值。请更新更高 LOD 层级的屏幕尺寸之后再次尝试。',
        },

        blockInputEventsTip: '该组件将拦截所有输入事件，防止输入穿透到屏幕下方的其它节点，一般用于屏幕上层 UI 的背景。',
    },
};
