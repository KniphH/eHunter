<template>
    <SimpleDialog
        :active="store.showDownloadConfirmDialog"
        :title="i18n.downloadConfirmTitle"
        :md-text="dialogText"
        :operations="operations"
        @close="onClose" />
</template>

<script setup lang="ts">
import SimpleDialog from '../widget/SimpleDialog.vue'
import { i18n } from '../../store/i18n'
import { store, storeAction } from '../../store/app'
import { GalleryDownloadService } from '../../service/GalleryDownloadService'
import { computed, ref, watch } from 'vue'

const isSubmitting = ref(false)
const errorMessage = ref('')

const dialogText = computed(() => {
    const base = `${i18n.value.downloadConfirmMessage}\n\n${i18n.value.downloadAuthorizeTip}`
    return errorMessage.value ? `${base}\n\n**${errorMessage.value}**` : base
})

function startDownload() {
    if (isSubmitting.value) {
        return
    }
    const albumService = storeAction.getAlbumService()
    if (!albumService) {
        errorMessage.value = i18n.value.downloadNoService
        return
    }
    errorMessage.value = ''
    isSubmitting.value = true
    try {
        const downloadService = new GalleryDownloadService()
        const taskId = `download-${Date.now()}-${Math.round(Math.random() * 1000)}`
        const pageCount = store.pageCount
        storeAction.registerDownloadRunner(taskId, downloadService)
        storeAction.startDownloadTask(taskId, store.albumTitle, pageCount)
        void downloadService.run({
            taskId,
            albumService,
            galleryTitle: store.albumTitle,
            introUrl: albumService.getIntroUrl(),
            pageCount,
            chunkSize: store.downloadChunkSize,
            autoRetryByOtherSource: store.autoRetryByOtherSource,
            eHunterVersion: '',
            onStatus: (event) => {
                storeAction.applyDownloadStatusEvent(taskId, store.albumTitle, event)
            },
        }).catch((e) => {
            const isAborted = e instanceof Error && e.message === 'DOWNLOAD_ABORTED'
            storeAction.applyDownloadStatusEvent(taskId, store.albumTitle, {
                phase: isAborted ? 'partial' : 'failed',
                severity: isAborted ? 'warning' : 'error',
                message: isAborted ? i18n.value.downloadAborted : i18n.value.downloadFailed,
                processedPages: 0,
                totalPages: pageCount,
                failedPages: pageCount,
            })
        }).finally(() => {
            storeAction.clearDownloadRunner(taskId)
        })
        onClose()
    } catch (e) {
        isSubmitting.value = false
        errorMessage.value = i18n.value.downloadFailed
    }
}

// 必须是 computed：该组件在 TopBar 常驻挂载，setup 期一次性捕获 i18n.value.cancel/confirm
// 会让运行时切换语言后按钮文案停留在旧语言。
const operations = computed(() => [
    {
        name: i18n.value.cancel,
        btnType: 'plain',
        isCloseModal: true,
        disabled: isSubmitting.value,
    },
    {
        name: i18n.value.confirm,
        btnType: 'positive',
        isCloseModal: false,
        loading: isSubmitting.value,
        disabled: isSubmitting.value,
        onClick: startDownload,
    }
])

watch(() => store.showDownloadConfirmDialog, open => {
    if (open) {
        isSubmitting.value = false
        errorMessage.value = ''
    }
})

function onClose() {
    isSubmitting.value = false
    errorMessage.value = ''
    storeAction.closeDownloadConfirmDialog()
}
</script>