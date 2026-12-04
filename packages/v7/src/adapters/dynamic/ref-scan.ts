/**
 * 兼容导出：动态代码的 ref 扫描已下沉到 domain，供 `deriveReferences`（写事务依赖边）
 * 与解析器预加载共用同一套“跳过字符串/注释”的扫描逻辑，避免两套正则产生不同依赖图。
 */
export { maskNonCode, scanCodeRefs, type CodeRef } from '../../domain/code-ref.js'
