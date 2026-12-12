document.getElementById('doPrint').addEventListener('click', function () { window.print(); });
document.getElementById('doClose').addEventListener('click', function () { if (window.opener) window.close(); else history.back(); });
if (/[?&]autoprint=1/.test(location.search)) window.addEventListener('load', function () { setTimeout(function () { window.print(); }, 300); });
