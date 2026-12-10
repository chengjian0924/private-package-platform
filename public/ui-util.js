/* 跨脚本共享的无状态工具：app.js 与 manual-editor.js 各自是独立 IIFE，
   此前两份转义实现并存（manual-editor 版还漏了单引号），收敛到这里单实现。
   浏览器由 index.html 先行加载；node 单测独立 require manual-editor.js 时，
   由那里的引导逻辑按兄弟路径 require 本文件，同一实现挂到 globalThis。 */
(function () {
  'use strict';
  globalThis.YJUI = {
    /** HTML 转义：& < > " ' 五个字符，属性值（双引号包裹）与文本节点通用 */
    escapeHtml: function (value) {
      return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }
  };
})();
