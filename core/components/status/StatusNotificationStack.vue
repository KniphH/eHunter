<template>
    <section
        v-if="store.downloadNotifications.length > 0"
        class="status-notification-stack"
        role="region"
        aria-live="polite"
        aria-relevant="additions text"
        :aria-label="i18n.notificationStackLabel">
        <transition-group name="vertical-list" tag="div" class="list">
            <StatusNotificationItem
                v-for="item in store.downloadNotifications"
                :key="item.notificationId"
                :item="item"
                @dismiss="dismiss"
                @action="onAction" />
        </transition-group>
    </section>
</template>

<script setup lang="ts">
import StatusNotificationItem from './StatusNotificationItem.vue'
import { store, storeAction } from '../../store/app'
import { i18n } from '../../store/i18n'

function dismiss(notificationId: string) {
    storeAction.dismissDownloadNotification(notificationId)
}

function onAction(notificationId: string, actionId: string) {
    storeAction.triggerDownloadNotificationAction(notificationId, actionId)
}
</script>

<style lang="scss" scoped>
section, div {
    display: flex;
    flex-direction: row;
}

.status-notification-stack {
    position: fixed;
    right: calc(8px + var(--eh-safe-right, 0px));
    bottom: calc(28px + var(--eh-safe-bottom, 0px));
    z-index: var(--eh-z-toast, 700);
    pointer-events: none;

    > .list {
        flex-direction: column;
        align-items: flex-end;
        gap: 8px;
        pointer-events: auto;
    }
}

@media only screen and (max-width: 767px) {
    .status-notification-stack {
        right: calc(6px + var(--eh-safe-right, 0px));
        bottom: calc(32px + var(--eh-safe-bottom, 0px));
    }
}
</style>
