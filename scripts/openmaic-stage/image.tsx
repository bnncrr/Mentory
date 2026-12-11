import React from 'react';
export default function Image({fill,unoptimized,priority,loader,sizes,...props}){
  return <img {...props} sizes={sizes} style={fill?{position:'absolute',inset:0,width:'100%',height:'100%',...props.style}:props.style}/>;
}
