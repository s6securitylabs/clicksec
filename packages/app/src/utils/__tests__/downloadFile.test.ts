import { downloadTextFile } from '@/utils/downloadFile';

describe('downloadTextFile', () => {
  const originalURLMethods = {
    createObjectURL: Object.getOwnPropertyDescriptor(URL, 'createObjectURL'),
    revokeObjectURL: Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL'),
  };
  let createObjectURL: jest.Mock<string, [Blob]>;
  let revokeObjectURL: jest.Mock;
  let click: jest.SpyInstance;

  beforeEach(() => {
    createObjectURL = jest.fn((_blob: Blob) => 'blob:fake');
    revokeObjectURL = jest.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    click = jest
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    // jsdom may not provide these methods; restore absence as well as values.
    for (const [key, descriptor] of Object.entries(originalURLMethods)) {
      if (descriptor) {
        Object.defineProperty(URL, key, descriptor);
      } else {
        Reflect.deleteProperty(URL, key);
      }
    }
  });

  it('creates an object URL, clicks a download anchor, and revokes the URL', () => {
    downloadTextFile('import {}', 'hyperdx-import.tf');

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(createObjectURL.mock.calls[0][0].type).toBe('text/plain');
    expect(click).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:fake');
  });

  it('removes the anchor from the document after clicking', () => {
    downloadTextFile('import {}', 'hyperdx-import.tf');

    expect(document.querySelectorAll('a')).toHaveLength(0);
  });
});
