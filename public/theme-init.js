(function () {
  var theme = 'washi';
  try {
    theme = localStorage.getItem('cc-web-theme') || 'washi';
  } catch (e) {}
  document.documentElement.dataset.theme = theme;
})();
