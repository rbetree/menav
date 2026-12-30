// 构建侧、版本脚本与运行时共用的索引文件名和默认相对路径；src/shared 允许两侧引用
const SEARCH_INDEX_FILE_NAME = 'search-index.json';
const DEFAULT_SEARCH_INDEX_URL = `./${SEARCH_INDEX_FILE_NAME}`;

export { SEARCH_INDEX_FILE_NAME, DEFAULT_SEARCH_INDEX_URL };
