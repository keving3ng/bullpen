export function builtPath(test) {
  const built = test.replace(/\.ts$/u, '.js');
  return built.startsWith('web/') ? built.replace(/^web\//u, 'dist/web-test/') : built.replace(/^src\//u, 'dist/');
}
