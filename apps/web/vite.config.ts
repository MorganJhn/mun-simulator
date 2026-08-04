import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
export default defineConfig({ root:resolve(import.meta.dirname), plugins:[react()], server:{host:'127.0.0.1',port:Number(process.env.MUN_WEB_PORT??4311),proxy:{'/api':{target:`http://127.0.0.1:${Number(process.env.MUN_API_PORT??4310)}`}}}, build:{outDir:'dist',emptyOutDir:true} });
