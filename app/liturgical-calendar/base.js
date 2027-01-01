(() => {
	const url = new URL(".", document.currentScript.src);
	document.write(`<base href="${url.pathname}">`);
})();
