export const apiSuccess=(data:unknown)=>Response.json({success:true,data});
export const apiError=(code:string,status:number,error:string)=>Response.json({success:false,code,error},{status});
