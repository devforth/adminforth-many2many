<template>
  <div v-if="linksFailed" class="flex items-center gap-2 text-sm text-red-600 dark:text-red-400">
    {{ $t('Could not load the linked records') }}
    <Button type="button" @click="loadLinks">{{ $t('Retry') }}</Button>
  </div>
  <Select
    v-else
    class="w-full"
    :options="selectOptions"
    :modelValue="selected"
    @update:modelValue="onSelect"
    :readonly="readonly || linksLoading"
    multiple
    @search="loadForeignOptions"
    @scroll-near-end="scrollNearEnd"
  ></Select>
</template>


<script lang="ts" setup>
import { Button, Select } from '@/afcl'
import { ref, onMounted } from 'vue';
import { callAdminForthApi } from '@/utils';

const props = defineProps<{
  column: any,
  value: any,
  record: any,
  meta: any,
  resource: any,
  readonly?: boolean
}>();

const emit = defineEmits([
  'update:value',
]);

const selected = ref(props.value ?? [])
const selectOptions = ref([])
const pickedValues = ref([])
const currentSearch = ref('')
const lastSearch = ref('')
const loadOffset = ref(0);
const wasLimitReached = ref(false);
const linksLoading = ref(false);
const linksFailed = ref(false);

onMounted(loadLinks);

async function loadLinks() {
  linksFailed.value = false;
  if ( selected.value.length ) {
    linksLoading.value = true;
    const resp = await callAdminForthApi({
      method: 'POST',
      path: `/plugin/${props.meta.pluginInstanceId}/get-junctionResource-records`,
      body: {
        recordId: props.record[props.meta.resourcePrimaryKeyColumnName],
      },
    });
    linksLoading.value = false;
    if ( !resp?.data ) {
      linksFailed.value = true;
      return;
    }
    pickedValues.value = resp.data
  }
  loadForeignOptions();
}

async function loadForeignOptions(search = '', offset = 0) {
  lastSearch.value = currentSearch.value;
  currentSearch.value = search;
  try {
    const resp = await callAdminForthApi({
      method: 'POST',
      path: `/get_resource_foreign_data`,
      body: {
        resourceId: props.meta.junctionResourceId,
        column: props.meta.linkedColumnName,
        limit: 100,
        offset: offset,
        search: search,
      },
    });
    
    wasLimitReached.value = resp.items.length < 100;
    const removeValues = pickedValues.value.map(i => i.value);
    const result = resp.items.filter(item => !removeValues.includes(item.value));
    selectOptions.value = selectOptions.value.filter(item => !removeValues.includes(item.value));
    const removeValues2 = selectOptions.value.map(i => i.value);
    const finalResult = result.filter(item => !removeValues2.includes(item.value));

    selectOptions.value = [...pickedValues.value, ...selectOptions.value, ...finalResult];
  } catch (error) {
    console.error('Error loading foreign options:', error);
  }
}

function scrollNearEnd() {
  if ( lastSearch.value !== currentSearch.value ) {
    loadOffset.value = 0;
  } else {
    loadOffset.value += 100;
  }
  if ( wasLimitReached.value ) return;
  loadForeignOptions(currentSearch.value, loadOffset.value);
}

function onSelect(value: any[]) {
  selected.value = value;
  pickedValues.value = selectOptions.value.filter(i => selected.value.includes(i.value));
  emit('update:value', selected.value);
}

</script>