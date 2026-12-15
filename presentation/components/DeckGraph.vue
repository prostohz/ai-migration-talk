<script setup lang="ts">
import migration from '../diagrams/migration-graph.svg?raw'
import dependency from '../diagrams/dependency-graph.svg?raw'
import batches from '../diagrams/batch-graph.svg?raw'
import contextRot from '../diagrams/context-rot.svg?raw'
import batchOrder from '../diagrams/batch-order.svg?raw'
import agreement from '../diagrams/agreement.svg?raw'
import parallelBatches from '../diagrams/parallel-batches.svg?raw'
import pipeline from '../diagrams/pipeline.svg?raw'
import acceptance from '../diagrams/acceptance.svg?raw'

const graphs = { migration, dependency, batches, contextRot, batchOrder, agreement, parallelBatches, pipeline, acceptance }
defineProps<{ name: keyof typeof graphs }>()
</script>

<template>
  <!-- Встраиваем локальные SVG, чтобы подписи использовали шрифт слайдов. -->
  <div class="deck-graph" v-html="graphs[name]" />
</template>
