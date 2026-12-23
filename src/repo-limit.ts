export function repoFull(project: string, activeProjects: readonly string[], runCeiling: number): boolean {
  const running = activeProjects.filter((name) => name === project).length;
  return running >= runCeiling;
}
