<script setup lang="ts">
import { useData } from 'vitepress'
import DefaultTheme from 'vitepress/theme-without-fonts'

const { frontmatter } = useData()
</script>

<template>
  <DefaultTheme.Layout>
    <template #layout-top>
      <div v-if="frontmatter.pageClass === 'archive-home'" class="fork-corner">
        <a href="https://github.com/YaoZeyuan/stablog" target="_blank" rel="noopener noreferrer">Fork me on GitHub</a>
      </div>
    </template>
  </DefaultTheme.Layout>
</template>
