const error = document.body.dataset.error;
document.getElementById('result').textContent = error || 'Test callback received. Results are available in the login tester. You can close this window.';
if (window.opener) window.opener.postMessage({ type: 'ramble-login-complete', id: document.body.dataset.run, error }, location.origin);
