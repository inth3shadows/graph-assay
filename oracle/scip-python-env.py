#!/usr/bin/env python3
# scip-python 0.6.8's own package probe (dist/scip-python.js, gatherPackageData; MIT, Sourcegraph),
# verbatim below this header.
# oracle/scip-python.sh runs it on the host and hands the result to the sandboxed indexer as
# --environment, which scip-python reads instead of running pip and python itself (#8).
import sys
import json
import importlib.metadata

def get_package_info(package_names):
    results = []
    package_set = set(package_names)  # Use set for faster lookup
    
    for dist in importlib.metadata.distributions():
        if dist.name in package_set:
            files = []
            
            # Get files for this package
            if dist.files:
                for file_path in dist.files:
                    file_str = str(file_path)
                    
                    # Skip cached or out-of-project files
                    if file_str.startswith('..') or '__pycache__' in file_str:
                        continue
                    
                    # Only include .py and .pyi files
                    if file_str.endswith(('.py', '.pyi')):
                        files.append(file_str)
            
            results.append({
                'name': dist.name,
                'version': dist.version,
                'files': files
            })
    
    return results

if __name__ == '__main__':
    package_names = set(sys.argv[1:])
    package_info = get_package_info(package_names)
    json.dump(package_info, sys.stdout)
