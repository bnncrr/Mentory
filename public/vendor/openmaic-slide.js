// Mount the upstream tool view inside the existing opaque board iframe.
const metadata = JSON.parse(document.querySelector('#openmaic-slide-data').textContent);
const mount = document.querySelector('#openmaic-slide');
const jsx = (type, props, key) => React.createElement(type, key === undefined ? props : {...props, key});
const runtime = {jsx, jsxs:jsx, Fragment:React.Fragment};

window.__ModuleLoader__ = {
  load({factory}) {
    const module = factory(name => {
      if (name === 'react') return React;
      if (name === 'react/jsx-runtime') return runtime;
      throw new Error('未知的 OpenMAIC 渲染依赖 ' + name);
    });
    module.apply({slots:{
      inject(_name, register) { register(); },
      register(slot, View) {
        if (slot.key !== 'openmaic_slide') return;
        const result = {kind:'result', content:[], meta:metadata};
        ReactDOM.createRoot(mount).render(React.createElement(View,{block:result}));
      },
    }});
  },
};
