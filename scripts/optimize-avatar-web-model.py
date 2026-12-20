#!/usr/bin/env python3
"""Losslessly recompress embedded PNG streams and repack a self-contained GLB.
Geometry, texture pixels, model metadata and image indices are preserved.
"""
import argparse, json, struct, zlib
from pathlib import Path

def optimize_png(data):
    if not data.startswith(b'\x89PNG\r\n\x1a\n'): return data
    chunks=[];offset=8
    while offset<len(data):
        size=struct.unpack_from('>I',data,offset)[0]
        kind=data[offset+4:offset+8];payload=data[offset+8:offset+8+size]
        chunks.append((kind,payload));offset+=size+12
    if any(kind==b'acTL' for kind,_ in chunks): return data
    compressed=b''.join(payload for kind,payload in chunks if kind==b'IDAT')
    if not compressed:return data
    pixels=zlib.decompress(compressed);replacement=zlib.compress(pixels,9)
    assert zlib.decompress(replacement)==pixels
    if len(replacement)>=len(compressed):return data
    output=bytearray(data[:8]);written=False
    for kind,payload in chunks:
        if kind==b'IDAT':
            if written:continue
            payload=replacement;written=True
        output+=struct.pack('>I',len(payload))+kind+payload+struct.pack('>I',zlib.crc32(kind+payload))
    return bytes(output)

def optimize(source):
    magic,version,total=struct.unpack_from('<III',source)
    assert magic==0x46546C67 and version==2 and total==len(source)
    length,kind=struct.unpack_from('<II',source,12);assert kind==0x4E4F534A
    document=json.loads(source[20:20+length]);start=20+length
    binary_length,binary_kind=struct.unpack_from('<II',source,start);assert binary_kind==0x004E4942
    binary=source[start+8:start+8+binary_length]
    png_views={image['bufferView'] for image in document['images'] if image.get('mimeType')=='image/png'}
    result=bytearray();previous_end=0
    for index,view in sorted(enumerate(document['bufferViews']),key=lambda pair:pair[1].get('byteOffset',0)):
        offset=view.get('byteOffset',0);size=view['byteLength'];assert view.get('buffer',0)==0 and offset>=previous_end
        data=binary[offset:offset+size];assert len(data)==size
        if index in png_views:data=optimize_png(data)
        result+=b'\0'*((-len(result))%4);view['byteOffset']=len(result);view['byteLength']=len(data);result+=data
        previous_end=offset+size
    document['buffers'][0]['byteLength']=len(result)
    result+=b'\0'*((-len(result))%4)
    metadata=json.dumps(document,separators=(',',':'),ensure_ascii=False).encode();metadata+=b' '*((-len(metadata))%4)
    return struct.pack('<III',magic,version,28+len(metadata)+len(result))+struct.pack('<II',len(metadata),kind)+metadata+struct.pack('<II',len(result),binary_kind)+result

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('source',type=Path);parser.add_argument('output',type=Path);args=parser.parse_args()
    original=args.source.read_bytes();optimized=optimize(original);args.output.write_bytes(optimized)
    print(f'Lossless model optimization: {len(original)} -> {len(optimized)} bytes ({len(original)-len(optimized)} saved)')
