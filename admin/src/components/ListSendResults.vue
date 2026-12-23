<script setup lang="ts">
import { count, dateLabel, sendStateBadge } from '../composables/digestView';
import { listSendNotes, listSendStateLabel, pressedLine, type ListSend } from '../composables/listSendView';

/** The sends to other lists: of one run, or (with `runDates`) of the history's 14 days. */
defineProps<{ sends: ListSend[]; runDates?: Record<string, string> }>();
</script>

<template>
  <table class="stack list-results">
    <thead>
      <tr>
        <th v-if="runDates">Digest</th>
        <th>Lists</th>
        <th>Status</th>
        <th>Pressed</th>
        <th class="num">Counted</th>
        <th class="num">Sent</th>
        <th class="num">Unsubscribes</th>
        <th class="num">Bounces</th>
        <th class="num">Complaints</th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="s in sends" :key="s.id">
        <td v-if="runDates" data-label="Digest">{{ runDates[s.runId] ? dateLabel(runDates[s.runId]) : '—' }}</td>
        <td class="cell-lead">
          {{ s.lists.join(', ') }}
          <p v-for="n in listSendNotes(s)" :key="n" class="muted result-note">{{ n }}</p>
        </td>
        <td data-label="Status">
          <span class="badge" :class="sendStateBadge(s.state)">{{ listSendStateLabel(s) }}</span>
        </td>
        <td class="cell-full cell-late" data-label="Pressed">{{ pressedLine(s) }}</td>
        <td class="num" data-label="Counted">{{ count(s.counted) }}</td>
        <td class="num" data-label="Sent">{{ count(s.sent) }}</td>
        <td class="num" data-label="Unsubscribes">{{ count(s.unsubscribes) }}</td>
        <td class="num" data-label="Bounces">{{ count(s.bounces) }}</td>
        <td class="num" data-label="Complaints">{{ count(s.complaints) }}</td>
      </tr>
    </tbody>
  </table>
</template>

<style scoped>
.num {
  font-variant-numeric: tabular-nums;
}
th.num,
td.num {
  text-align: right;
}
.result-note {
  margin: 4px 0 0;
  font-size: 12px;
  font-weight: 400;
  overflow-wrap: anywhere;
}
</style>
