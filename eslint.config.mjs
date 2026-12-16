import antfu from '@antfu/eslint-config'

export default antfu({
  ignores: ['dist/**', 'public/**'],
  formatters: true,
  vue: true,
})
