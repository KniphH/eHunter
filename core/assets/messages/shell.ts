/** 界面外壳：全屏、停靠栏、面板与顶栏动作 */
export const shell: Record<string, { cn: string, en: string, jp: string }> = {
    fullScreen: {
        cn: '全屏',
        en: 'Full screen',
        jp: '全画面表示'
    },
    dockLeft: {
        cn: '停靠左侧',
        en: 'Dock left',
        jp: '左にドック'
    },
    dockRight: {
        cn: '停靠右侧',
        en: 'Dock right',
        jp: '右にドック'
    },
    dockBottom: {
        cn: '停靠底部',
        en: 'Dock bottom',
        jp: '下にドック'
    },
    resizePanel: {
        cn: '调整面板尺寸',
        en: 'Resize panel',
        jp: 'パネルサイズ調整'
    },
    resizePanelHint: {
        cn: '拖动或使用方向键调整面板尺寸',
        en: 'Drag or use arrow keys to resize the panel',
        jp: 'ドラッグまたは矢印キーでパネルサイズを調整'
    },
    dockHandle: {
        cn: '缩略图停靠栏，拖动或使用方向键切换停靠位置',
        en: 'Thumbnail dock handle. Drag or use arrow keys to change dock position',
        jp: 'サムネイルドック。ドラッグまたは矢印キーで位置を変更'
    },
    closeEHunter: {
        cn: '关闭eHunter',
        en: 'Close eHunter',
        jp: 'eHunter閉じる'
    },
    toggleTopBar: {
        cn: '显示/隐藏顶栏',
        en: 'Show/hide top bar',
        jp: 'トップバーの表示/非表示'
    },
    toggleMoreSettings: {
        cn: '显示/隐藏更多设置 [Shift]',
        en: 'Show/hide more settings [Shift]',
        jp: '他の設定を表示/隠す [Shift]'
    },
    openMoreSettingsModal: {
        cn: '更多设置',
        en: 'More settings',
        jp: '詳細設定'
    },
    more: {
        cn: '更多',
        en: 'More',
        jp: 'もっと'
    },
    moreSettings: {
        cn: '更多设置',
        en: 'More settings',
        jp: '詳細設定'
    },
    quickPreview: {
        cn: '快速预览',
        en: 'Quick preview',
        jp: 'クイックプレビュー'
    },
    openLocalFolder: {
        cn: '打开本地文件夹',
        en: 'Open local folder',
        jp: 'ローカルフォルダを開く'
    },
}
