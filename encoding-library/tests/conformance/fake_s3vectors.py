"""An S3 Vectors client in memory, for tests of adapters.s3vectors.

Every request is checked against botocore's own model of the service when
botocore is installed (argument names, types, required members, sizes), so a
call the real client would refuse before sending fails here too. `calls`
keeps every request as (operation, arguments).

PutVectors replaces a vector with the same key; DeleteVectors ignores a key
that is not there; a QueryVectors distance is 1 - cosine; ListVectors and
ListIndexes page with `page_size` entries a page.
"""
import math

_OPERATIONS = {"create_index": "CreateIndex", "get_index": "GetIndex", "list_indexes": "ListIndexes",
               "put_vectors": "PutVectors", "delete_vectors": "DeleteVectors", "list_vectors": "ListVectors",
               "get_vectors": "GetVectors", "query_vectors": "QueryVectors",
               "list_tags_for_resource": "ListTagsForResource"}


class FakeClientError(Exception):
    def __init__(self, code: str, message: str = ""):
        super().__init__(f"{code}: {message}")
        self.response = {"Error": {"Code": code, "Message": message}}


def _service_model():
    try:
        import botocore.session

        return botocore.session.get_session().get_service_model("s3vectors")
    except Exception:
        return None


def _matches(metadata: dict, condition: dict) -> bool:
    for name, test in condition.items():
        if name == "$and":
            if not all(_matches(metadata, c) for c in test):
                return False
        elif name == "$or":
            if not any(_matches(metadata, c) for c in test):
                return False
        elif name.startswith("$"):
            raise FakeClientError("ValidationException", f"unknown filter operator {name}")
        else:
            tests = test if isinstance(test, dict) else {"$eq": test}
            for operator, value in tests.items():
                present = name in metadata
                if operator == "$eq":
                    ok = present and metadata[name] == value
                elif operator == "$ne":
                    ok = not present or metadata[name] != value
                elif operator == "$in":
                    ok = present and metadata[name] in value
                elif operator == "$nin":
                    ok = not present or metadata[name] not in value
                elif operator == "$exists":
                    ok = present == bool(value)
                else:
                    raise FakeClientError("ValidationException", f"unknown filter operator {operator}")
                if not ok:
                    return False
    return True


def _cosine(a, b) -> float:
    norms = math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b))
    return sum(x * y for x, y in zip(a, b)) / norms if norms else 0.0


class FakeS3Vectors:
    def __init__(self, page_size: int = 7):
        self.indexes: dict[tuple[str, str], dict] = {}
        self.calls: list[tuple[str, dict]] = []
        self.page_size = page_size
        self._model = _service_model()

    def _called(self, operation: str, arguments: dict) -> None:
        self.calls.append((operation, arguments))
        if self._model is not None:
            from botocore.validate import ParamValidator

            report = ParamValidator().validate(arguments, self._model.operation_model(_OPERATIONS[operation]).input_shape)
            if report.has_errors():
                raise FakeClientError("ParamValidationError", report.generate_report())

    def _index(self, bucket, name) -> dict:
        try:
            return self.indexes[(bucket, name)]
        except KeyError:
            raise FakeClientError("NotFoundException", "the index does not exist") from None

    def _page(self, entries: list, token, limit):
        start = int(token) if token else 0
        size = min(self.page_size, limit or self.page_size)
        page = entries[start:start + size]
        return page, (str(start + size) if start + size < len(entries) else None)

    def create_index(self, **arguments):
        self._called("create_index", arguments)
        key = (arguments["vectorBucketName"], arguments["indexName"])
        if key in self.indexes:
            raise FakeClientError("ConflictException", "the index exists")
        arn = f"arn:aws:s3vectors:us-east-1:123456789012:bucket/{key[0]}/index/{key[1]}"
        self.indexes[key] = {"arn": arn, "dimension": arguments["dimension"], "metric": arguments["distanceMetric"],
                             "dataType": arguments["dataType"], "tags": dict(arguments.get("tags") or {}),
                             "metadataConfiguration": arguments.get("metadataConfiguration") or {}, "vectors": {}}
        return {"indexArn": arn}

    def get_index(self, **arguments):
        self._called("get_index", arguments)
        index = self._index(arguments["vectorBucketName"], arguments["indexName"])
        return {"index": {"vectorBucketName": arguments["vectorBucketName"], "indexName": arguments["indexName"],
                          "indexArn": index["arn"], "dataType": index["dataType"], "dimension": index["dimension"],
                          "distanceMetric": index["metric"], "metadataConfiguration": index["metadataConfiguration"]}}

    def list_indexes(self, **arguments):
        self._called("list_indexes", arguments)
        prefix = arguments.get("prefix", "")
        names = sorted(name for bucket, name in self.indexes
                       if bucket == arguments["vectorBucketName"] and name.startswith(prefix))
        page, token = self._page(names, arguments.get("nextToken"), arguments.get("maxResults"))
        out = {"indexes": [{"vectorBucketName": arguments["vectorBucketName"], "indexName": name,
                            "indexArn": self.indexes[(arguments["vectorBucketName"], name)]["arn"]} for name in page]}
        return {**out, "nextToken": token} if token else out

    def list_tags_for_resource(self, **arguments):
        self._called("list_tags_for_resource", arguments)
        for index in self.indexes.values():
            if index["arn"] == arguments["resourceArn"]:
                return {"tags": dict(index["tags"])}
        raise FakeClientError("NotFoundException", "no such resource")

    def put_vectors(self, **arguments):
        self._called("put_vectors", arguments)
        index = self._index(arguments["vectorBucketName"], arguments["indexName"])
        for vector in arguments["vectors"]:
            if len(vector["data"]["float32"]) != index["dimension"]:
                raise FakeClientError("ValidationException", "the vector has another dimension than the index")
            index["vectors"][vector["key"]] = {"data": list(vector["data"]["float32"]),
                                               "metadata": dict(vector.get("metadata") or {})}
        return {}

    def delete_vectors(self, **arguments):
        self._called("delete_vectors", arguments)
        index = self._index(arguments["vectorBucketName"], arguments["indexName"])
        for key in arguments["keys"]:
            index["vectors"].pop(key, None)
        return {}

    def list_vectors(self, **arguments):
        self._called("list_vectors", arguments)
        index = self._index(arguments["vectorBucketName"], arguments["indexName"])
        page, token = self._page(sorted(index["vectors"]), arguments.get("nextToken"), arguments.get("maxResults"))
        out = {"vectors": [{"key": key, **({"metadata": dict(index["vectors"][key]["metadata"])}
                                           if arguments.get("returnMetadata") else {})} for key in page]}
        return {**out, "nextToken": token} if token else out

    def get_vectors(self, **arguments):
        self._called("get_vectors", arguments)
        index = self._index(arguments["vectorBucketName"], arguments["indexName"])
        held = [(key, index["vectors"][key]) for key in arguments["keys"] if key in index["vectors"]]
        return {"vectors": [{"key": key, **({"metadata": dict(vector["metadata"])} if arguments.get("returnMetadata") else {})}
                            for key, vector in held]}

    def query_vectors(self, **arguments):
        self._called("query_vectors", arguments)
        index = self._index(arguments["vectorBucketName"], arguments["indexName"])
        query = arguments["queryVector"]["float32"]
        if len(query) != index["dimension"]:
            raise FakeClientError("ValidationException", "the query vector has another dimension than the index")
        unfilterable = set(index["metadataConfiguration"].get("nonFilterableMetadataKeys") or ())
        condition = arguments.get("filter")

        def named(c):
            for name, test in (c or {}).items():
                if name in ("$and", "$or"):
                    for inner in test:
                        yield from named(inner)
                else:
                    yield name

        if unfilterable & set(named(condition)):
            raise FakeClientError("ValidationException", "a filter names a non-filterable metadata key")
        scored = sorted(((1.0 - _cosine(query, v["data"]), key, v) for key, v in index["vectors"].items()
                         if condition is None or _matches(v["metadata"], condition)), key=lambda s: (s[0], s[1]))
        out = []
        for distance, key, vector in scored[:arguments["topK"]]:
            item = {"key": key}
            if arguments.get("returnDistance"):
                item["distance"] = distance
            if arguments.get("returnMetadata"):
                item["metadata"] = dict(vector["metadata"])
            out.append(item)
        return {"vectors": out, "distanceMetric": index["metric"]}
