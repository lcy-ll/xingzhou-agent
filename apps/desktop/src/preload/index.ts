import { contextBridge, ipcRenderer } from 'electron';
import { channels, type DesktopBridge } from '../shared/desktop';

const tasks: DesktopBridge = {
  startChat: request => ipcRenderer.invoke(channels.startChat, request),
  setConversationProject: request => ipcRenderer.invoke(channels.setConversationProject, request),
  getSidebar: () => ipcRenderer.invoke(channels.getSidebar),
  updateSidebarItem: request => ipcRenderer.invoke(channels.updateSidebarItem, request),
  createSidebarSection: request => ipcRenderer.invoke(channels.createSidebarSection, request),
  archiveProjectChats: request => ipcRenderer.invoke(channels.archiveProjectChats, request),
  revealProject: request => ipcRenderer.invoke(channels.revealProject, request),
  forkConversation: request => ipcRenderer.invoke(channels.forkConversation, request),
  deleteConversation: request => ipcRenderer.invoke(channels.deleteConversation, request),
  openConversationWindow: request => ipcRenderer.invoke(channels.openConversationWindow, request),
  exportConversation: request => ipcRenderer.invoke(channels.exportConversation, request),
  copyConversation: request => ipcRenderer.invoke(channels.copyConversation, request),
  getSettings: () => ipcRenderer.invoke(channels.getSettings),
  getContextBaseline: request => ipcRenderer.invoke(channels.getContextBaseline, request),
  saveModelSettings: request => ipcRenderer.invoke(channels.saveModelSettings, request),
  saveModelProvider: request => ipcRenderer.invoke(channels.saveModelProvider, request),
  activateModelProvider: request => ipcRenderer.invoke(channels.activateModelProvider, request),
  deleteModelProvider: request => ipcRenderer.invoke(channels.deleteModelProvider, request),
  revealModelProviderKey: request => ipcRenderer.invoke(channels.revealModelProviderKey, request),
  testModelConnection: request => ipcRenderer.invoke(channels.testModelConnection, request),
  selectModel: request => ipcRenderer.invoke(channels.selectModel, request),
  clearModelSettings: () => ipcRenderer.invoke(channels.clearModelSettings),
  listModels: request => ipcRenderer.invoke(channels.listModels, request),
  chooseProject: () => ipcRenderer.invoke(channels.chooseProject),
  addProject: request => ipcRenderer.invoke(channels.addProject, request),
  removeProject: request => ipcRenderer.invoke(channels.removeProject, request),
  startTask: request => ipcRenderer.invoke(channels.startTask, request),
  listTasks: request => ipcRenderer.invoke(channels.listTasks, request),
  getEvents: request => ipcRenderer.invoke(channels.getEvents, request),
  getTranscript: request => ipcRenderer.invoke(channels.getTranscript, request),
  updatePendingInstruction: request => ipcRenderer.invoke(channels.updatePendingInstruction, request),
  getDiff: request => ipcRenderer.invoke(channels.getDiff, request),
  cancelTask: request => ipcRenderer.invoke(channels.cancelTask, request),
  replyToTask: request => ipcRenderer.invoke(channels.replyToTask, request),
  previewUndo: request => ipcRenderer.invoke(channels.previewUndo, request),
  undoTask: request => ipcRenderer.invoke(channels.undoTask, request),
  listFiles: request => ipcRenderer.invoke(channels.listFiles, request),
  readFile: request => ipcRenderer.invoke(channels.readFile, request),
  openHtmlFile: request => ipcRenderer.invoke(channels.openHtmlFile, request),
  previewSave: request => ipcRenderer.invoke(channels.previewSave, request),
  saveFile: request => ipcRenderer.invoke(channels.saveFile, request),
  latestFileSave: request => ipcRenderer.invoke(channels.latestFileSave, request),
  previewFileUndo: request => ipcRenderer.invoke(channels.previewFileUndo, request),
  undoFileSave: request => ipcRenderer.invoke(channels.undoFileSave, request),
};
contextBridge.exposeInMainWorld('desktopTasks', tasks);

if (process.isMainFrame && process.argv.includes('--xingzhou-test-window-state')) {
  contextBridge.exposeInMainWorld('testWindowState', () => ipcRenderer.invoke('test:window-state'));
}
