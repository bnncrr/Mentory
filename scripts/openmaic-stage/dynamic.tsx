import React,{Suspense,lazy} from 'react';
export default function dynamic(loader,{loading:Loading=()=>null}={}){
  const Component=lazy(loader);
  return props=><Suspense fallback={<Loading/>}><Component {...props}/></Suspense>;
}
